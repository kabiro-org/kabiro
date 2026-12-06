import { resolvedLocale, t } from "../i18n/client";

export interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

export interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly [index: number]: SpeechRecognitionAlternativeLike | undefined;
}

export interface SpeechRecognitionEventLike {
  readonly resultIndex: number;
  readonly results: {
    readonly length: number;
    readonly [index: number]: SpeechRecognitionResultLike | undefined;
  };
}

export interface SpeechRecognitionErrorEventLike {
  readonly error?: string;
}

export interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort?(): void;
}

export type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

export interface VoiceServerStatus {
  readonly available: boolean;
  readonly streaming: boolean;
  readonly mode: "cluster" | "external" | "none";
  readonly maxBytes: number;
  readonly maxSeconds: number;
}

export type VoicePhase = "idle" | "connecting" | "recording" | "transcribing";
export type VoiceAudioLevels = readonly [number, number, number, number];

export const VOICE_CLAIM_EVENT = "kabiro:voice-claim";
export const DEFAULT_MAX_SECONDS = 180;
export const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
export const STREAM_HANDSHAKE_TIMEOUT_MS = 10_000;
export const STREAM_COMMIT_FALLBACK_MS = 16_000;
export const DEFAULT_VOICE_LEVELS: VoiceAudioLevels = [0.25, 0.45, 0.35, 0.25];

let cachedStatusPromise: Promise<VoiceServerStatus> | undefined;
let streamingDisabledForSession = false;

export function isStreamingDisabledForSession(): boolean {
  return streamingDisabledForSession;
}

export function disableStreamingForSession(): void {
  streamingDisabledForSession = true;
}

export function fetchVoiceServerStatus(): Promise<VoiceServerStatus> {
  if (typeof window === "undefined") {
    return Promise.resolve({
      available: false,
      streaming: false,
      mode: "none",
      maxBytes: DEFAULT_MAX_BYTES,
      maxSeconds: DEFAULT_MAX_SECONDS,
    });
  }
  if (!cachedStatusPromise) {
    cachedStatusPromise = fetch("/api/voice/status", {
      credentials: "same-origin",
      cache: "no-store",
    })
      .then(async (response) => {
        if (!response.ok) throw new Error("Voice status unavailable");
        const data = (await response.json()) as Partial<VoiceServerStatus>;
        return {
          available: Boolean(data.available),
          streaming: Boolean(data.streaming),
          mode: data.mode === "cluster" || data.mode === "external" ? data.mode : ("none" as const),
          maxBytes: typeof data.maxBytes === "number" ? data.maxBytes : DEFAULT_MAX_BYTES,
          maxSeconds: typeof data.maxSeconds === "number" ? data.maxSeconds : DEFAULT_MAX_SECONDS,
        };
      })
      .catch(() => {
        cachedStatusPromise = undefined;
        return {
          available: false,
          streaming: false,
          mode: "none" as const,
          maxBytes: DEFAULT_MAX_BYTES,
          maxSeconds: DEFAULT_MAX_SECONDS,
        };
      });
  }
  return cachedStatusPromise;
}

export function resolveSpeechRecognition(): SpeechRecognitionCtor | undefined {
  if (typeof window === "undefined") return undefined;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition;
}

export function canRecordAudio(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof MediaRecorder !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia)
  );
}

export function selectAudioMimeType(): string {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return "audio/webm";
  }
  const preferred = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
  for (const candidate of preferred) {
    if (MediaRecorder.isTypeSupported(candidate)) return candidate;
  }
  return "";
}

export function formatVoiceDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
}

export function speechErrorMessage(code?: string): string {
  switch (code) {
    case "not-allowed":
    case "service-not-allowed":
      return t("voice.errPermissionDenied");
    case "audio-capture":
      return t("voice.errNoMicrophone");
    case "no-speech":
      return t("voice.errNoSpeech");
    case "network":
      return t("voice.errBrowserUnavailable");
    default:
      return t("voice.errStoppedUnexpectedly");
  }
}

export function micAccessErrorMessage(cause: unknown): string {
  const name = cause instanceof Error ? cause.name : "";
  if (name === "NotAllowedError") return t("voice.errPermissionDenied");
  if (name === "NotFoundError") return t("voice.errNoMicrophone");
  return t("voice.errMicAccess");
}

export function resolveBrowserSpeechLanguage(): string {
  if (resolvedLocale() === "de") return "de-DE";
  return (typeof navigator !== "undefined" && navigator.language) || "en-US";
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}
