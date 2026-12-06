import { t, translateErrorCode } from "../i18n/client";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_SECONDS,
  micAccessErrorMessage,
  prefersReducedMotion,
  resolveBrowserSpeechLanguage,
  resolveSpeechRecognition,
  type SpeechRecognitionLike,
  selectAudioMimeType,
  speechErrorMessage,
  type VoiceAudioLevels,
  type VoicePhase,
  type VoiceServerStatus,
} from "./voice-capabilities";
import { startVoiceStreamSession, type VoiceStreamSession } from "./voice-stream-session";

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

class VoiceRecorder implements VoiceRecorderController {
  private mediaRecorder: MediaRecorder | undefined;
  private mediaStream: MediaStream | undefined;
  private audioContext: AudioContext | undefined;
  private streamSession: VoiceStreamSession | undefined;
  private rafID: number | undefined;
  private timerID: ReturnType<typeof setInterval> | undefined;
  private recognition: SpeechRecognitionLike | undefined;
  private chunks: Blob[] = [];
  private cancelled = false;
  private speechFinalBuffer = "";

  constructor(private readonly callbacks: VoiceRecorderCallbacks) {}

  async startStreaming(): Promise<void> {
    this.cancelled = false;
    this.callbacks.onInterim("");
    this.callbacks.onClearNotice();
    this.callbacks.onElapsed(0);

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(AUDIO_CONSTRAINTS);
    } catch (cause) {
      this.stopTimersAndAudio();
      this.callbacks.onPhase("idle");
      this.callbacks.onError(micAccessErrorMessage(cause));
      return;
    }
    if (this.cancelled) {
      for (const track of stream.getTracks()) track.stop();
      this.callbacks.onPhase("idle");
      return;
    }

    this.mediaStream = stream;
    this.callbacks.onPhase("connecting");
    this.streamSession = startVoiceStreamSession(stream, this.callbacks.getContextHint(), {
      getPhase: this.callbacks.getPhase,
      getMaxSeconds: () => this.callbacks.getServerStatus()?.maxSeconds,
      isCancelled: () => this.cancelled,
      onPhase: (next) => {
        if (next === "idle") this.streamSession = undefined;
        this.callbacks.onPhase(next);
      },
      onElapsed: this.callbacks.onElapsed,
      onLevels: this.callbacks.onLevels,
      onInterim: this.callbacks.onInterim,
      onTranscript: this.callbacks.onTranscript,
      onError: this.callbacks.onError,
      onFallbackToBatch: () => this.handleStreamFallback(),
      onStopAudio: () => this.stopTimersAndAudio(),
    });
  }

  async startServerBatch(): Promise<void> {
    this.cancelled = false;
    this.chunks = [];
    this.callbacks.onClearNotice();
    this.callbacks.onElapsed(0);
    try {
      const stream = await navigator.mediaDevices.getUserMedia(AUDIO_CONSTRAINTS);
      if (this.cancelled) {
        for (const track of stream.getTracks()) track.stop();
        this.callbacks.onPhase("idle");
        return;
      }
      this.beginMediaRecorderWithStream(stream);
    } catch (cause) {
      this.stopTimersAndAudio();
      this.callbacks.onPhase("idle");
      this.callbacks.onError(micAccessErrorMessage(cause));
    }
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
