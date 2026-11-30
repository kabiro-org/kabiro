import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import { dictationLanguagePreference, resolvedLocale, t, translateErrorCode } from "../i18n/client";
import { Icon } from "../icon";
import {
  canStreamPcmAudio,
  type PcmStreamCaptureHandle,
  startPcmStreamCapture,
} from "./voice-audio-worklet";

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly [index: number]: SpeechRecognitionAlternativeLike | undefined;
}

interface SpeechRecognitionEventLike {
  readonly resultIndex: number;
  readonly results: {
    readonly length: number;
    readonly [index: number]: SpeechRecognitionResultLike | undefined;
  };
}

interface SpeechRecognitionErrorEventLike {
  readonly error?: string;
}

interface SpeechRecognitionLike {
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

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

interface VoiceServerStatus {
  readonly available: boolean;
  readonly streaming: boolean;
  readonly mode: "cluster" | "external" | "none";
  readonly maxBytes: number;
  readonly maxSeconds: number;
}

type VoicePhase = "idle" | "connecting" | "recording" | "transcribing";

const VOICE_CLAIM_EVENT = "kabiro:voice-claim";
const DEFAULT_MAX_SECONDS = 180;
const STREAM_HANDSHAKE_TIMEOUT_MS = 10_000;
const STREAM_COMMIT_FALLBACK_MS = 16_000;
let cachedStatusPromise: Promise<VoiceServerStatus> | undefined;
let streamingDisabledForSession = false;

function fetchVoiceServerStatus(): Promise<VoiceServerStatus> {
  if (typeof window === "undefined") {
    return Promise.resolve({
      available: false,
      streaming: false,
      mode: "none",
      maxBytes: 10 * 1024 * 1024,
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
        const available = Boolean(data.available);
        return {
          available,
          streaming: Boolean(data.streaming),
          mode: data.mode === "cluster" || data.mode === "external" ? data.mode : ("none" as const),
          maxBytes: typeof data.maxBytes === "number" ? data.maxBytes : 10 * 1024 * 1024,
          maxSeconds: typeof data.maxSeconds === "number" ? data.maxSeconds : DEFAULT_MAX_SECONDS,
        };
      })
      .catch(() => {
        cachedStatusPromise = undefined;
        return {
          available: false,
          streaming: false,
          mode: "none" as const,
          maxBytes: 10 * 1024 * 1024,
          maxSeconds: DEFAULT_MAX_SECONDS,
        };
      });
  }
  return cachedStatusPromise;
}

function resolveSpeechRecognition(): SpeechRecognitionCtor | undefined {
  if (typeof window === "undefined") return undefined;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition;
}

function canRecordAudio(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof MediaRecorder !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia)
  );
}

function selectAudioMimeType(): string {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function")
    return "audio/webm";
  const preferred = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
  for (const candidate of preferred) {
    if (MediaRecorder.isTypeSupported(candidate)) return candidate;
  }
  return "";
}

function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
}

function speechErrorMessage(code?: string): string {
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

function micAccessErrorMessage(cause: unknown): string {
  const name = cause instanceof Error ? cause.name : "";
  if (name === "NotAllowedError") return t("voice.errPermissionDenied");
  if (name === "NotFoundError") return t("voice.errNoMicrophone");
  return t("voice.errMicAccess");
}

function resolveBrowserSpeechLanguage(): string {
  const preference = dictationLanguagePreference();
  if (preference === "de") return "de-DE";
  if (preference === "en") return "en-US";
  if (resolvedLocale() === "de") return "de-DE";
  return (typeof navigator !== "undefined" && navigator.language) || "en-US";
}

/**
 * Inserts dictated text cleanly at the textarea's caret (or appends with spacing)
 * and fires a standard input event so Solid/autosize handlers stay in sync.
 */
export function insertDictatedText(textarea: HTMLTextAreaElement, transcript: string): string {
  const clean = transcript.trim();
  if (!clean) return textarea.value;
  const current = textarea.value;
  const start = textarea.selectionStart ?? current.length;
  const end = textarea.selectionEnd ?? current.length;
  const before = current.slice(0, start);
  const after = current.slice(end);
  const needsLeadingSpace = before.length > 0 && !/[\s\n]$/.test(before);
  const needsTrailingSpace = after.length > 0 && !/^[\s\n.,!?;:]/.test(after);
  const insertion = `${needsLeadingSpace ? " " : ""}${clean}${needsTrailingSpace ? " " : ""}`;
  const next = `${before}${insertion}${after}`;
  const nextCaret = before.length + insertion.length;
  textarea.value = next;
  textarea.setSelectionRange(nextCaret, nextCaret);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  textarea.focus({ preventScroll: true });
  return next;
}

export interface VoiceInputButtonProps {
  disabled?: boolean | undefined;
  /** Called with finalized transcript text to insert into the host field. */
  onTranscript: (text: string) => void;
  /** Optional live interim update callback (used during live streaming and browser SpeechRecognition). */
  onInterim?: ((text: string) => void) | undefined;
  /** Called whenever active recording/listening state changes. */
  onStateChange?: ((active: boolean) => void) | undefined;
  /** Optional compact variant for dense toolbars (Chat / Review). */
  compact?: boolean | undefined;
  /** Optional short vocabulary hint (e.g. project name) for sharper technical transcription. */
  contextHint?: string | undefined;
}

/**
 * Reusable cross-browser voice dictation control:
 * - Prefers live PCM16 WebSocket streaming (/api/voice/stream) when supported by server & browser.
 * - Falls back automatically to cluster/external batch STT (/api/voice/transcribe) via MediaRecorder.
 * - Falls back gracefully to hardened Web Speech API when server STT isn't configured.
 */
export function VoiceInputButton(props: VoiceInputButtonProps) {
  const [serverStatus, setServerStatus] = createSignal<VoiceServerStatus | undefined>(undefined);
  const [speechAvailable, setSpeechAvailable] = createSignal(false);
  const [recorderAvailable, setRecorderAvailable] = createSignal(false);
  const [streamingAvailable, setStreamingAvailable] = createSignal(false);
  const [phase, setPhase] = createSignal<VoicePhase>("idle");
  const [elapsed, setElapsed] = createSignal(0);
  const [levels, setLevels] = createSignal<readonly [number, number, number, number]>([
    0.25, 0.45, 0.35, 0.25,
  ]);
  const [localInterim, setLocalInterim] = createSignal("");
  const [notice, setNotice] = createSignal("");

  const instanceID = crypto.randomUUID();
  let mediaRecorder: MediaRecorder | undefined;
  let mediaStream: MediaStream | undefined;
  let audioContext: AudioContext | undefined;
  let pcmCapture: PcmStreamCaptureHandle | undefined;
  let streamSocket: WebSocket | undefined;
  let streamReady = false;
  let streamCommitting = false;
  let emittedAnyFinal = false;
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  let commitTimer: ReturnType<typeof setTimeout> | undefined;
  const interimByItem = new Map<string, string>();
  let rafID: number | undefined;
  let timerID: ReturnType<typeof setInterval> | undefined;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let recognition: SpeechRecognitionLike | undefined;
  let chunks: Blob[] = [];
  let cancelled = false;
  let speechFinalBuffer = "";

  createEffect(
    () => true,
    () => {
      setSpeechAvailable(Boolean(resolveSpeechRecognition()));
      setRecorderAvailable(canRecordAudio());
      setStreamingAvailable(canStreamPcmAudio());
      void fetchVoiceServerStatus().then((status) => setServerStatus(status));
    },
  );

  createEffect(
    () => phase() === "recording" || phase() === "connecting",
    (active) => {
      if (!active || typeof window === "undefined") return;
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        cancelRecording();
      };
      window.addEventListener("keydown", onKeyDown, true);
      const onClaim = (event: Event) => {
        if ((event as CustomEvent<string>).detail !== instanceID) cancelRecording();
      };
      window.addEventListener(VOICE_CLAIM_EVENT, onClaim);
      return () => {
        window.removeEventListener("keydown", onKeyDown, true);
        window.removeEventListener(VOICE_CLAIM_EVENT, onClaim);
      };
    },
  );

  createEffect(
    () => phase() !== "idle",
    (active) => {
      props.onStateChange?.(active);
    },
  );

  function showError(message: string) {
    setNotice(message);
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      setNotice("");
      noticeTimer = undefined;
    }, 5_000);
  }

  function clearInterim() {
    interimByItem.clear();
    setLocalInterim("");
    props.onInterim?.("");
  }

  function clearStreamTimers() {
    if (handshakeTimer) {
      clearTimeout(handshakeTimer);
      handshakeTimer = undefined;
    }
    if (commitTimer) {
      clearTimeout(commitTimer);
      commitTimer = undefined;
    }
  }

  function stopPcmCapture() {
    if (pcmCapture) {
      pcmCapture.stop();
      pcmCapture = undefined;
    }
  }

  function stopTimersAndAudio() {
    if (timerID) {
      clearInterval(timerID);
      timerID = undefined;
    }
    if (rafID !== undefined) {
      cancelAnimationFrame(rafID);
      rafID = undefined;
    }
    stopPcmCapture();
    if (mediaStream) {
      for (const track of mediaStream.getTracks()) track.stop();
      mediaStream = undefined;
    }
    if (audioContext) {
      void audioContext.close().catch(() => {});
      audioContext = undefined;
    }
  }

  function closeStreamSocket(sendCancel = false) {
    clearStreamTimers();
    const ws = streamSocket;
    streamSocket = undefined;
    streamReady = false;
    streamCommitting = false;
    if (!ws) return;
    if (sendCancel && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: "cancel" }));
      } catch {}
    }
    try {
      ws.close(1000, "closed");
    } catch {}
  }

  function cleanupAll() {
    cancelled = true;
    if (noticeTimer) clearTimeout(noticeTimer);
    clearInterim();
    closeStreamSocket(true);
    stopTimersAndAudio();
    try {
      if (mediaRecorder && mediaRecorder.state !== "inactive") mediaRecorder.stop();
    } catch {}
    mediaRecorder = undefined;
    try {
      recognition?.abort?.();
      recognition?.stop();
    } catch {}
    recognition = undefined;
  }

  onCleanup(cleanupAll);

  const useStreamingSTT = () =>
    Boolean(serverStatus()?.streaming && streamingAvailable() && !streamingDisabledForSession);
  const useServerSTT = () => Boolean(serverStatus()?.available && recorderAvailable());
  const supported = () => useStreamingSTT() || useServerSTT() || speechAvailable();

  function beginMediaRecorderWithStream(stream: MediaStream) {
    chunks = [];
    mediaStream = stream;

    const mimeType = selectAudioMimeType();
    const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    mediaRecorder = recorder;

    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) chunks.push(event.data);
    };

    recorder.onstop = () => {
      stopTimersAndAudio();
      const wasCancelled = cancelled;
      const recorded = chunks;
      chunks = [];
      mediaRecorder = undefined;
      if (wasCancelled || recorded.length === 0) {
        setPhase("idle");
        return;
      }
      const blobType = recorder.mimeType || mimeType || "audio/webm";
      const blob = new Blob(recorded, { type: blobType });
      void uploadForTranscription(blob);
    };

    // Live audio-level bars (skipped when reduced motion is requested)
    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!reducedMotion && typeof AudioContext !== "undefined") {
      try {
        const ctx = new AudioContext();
        audioContext = ctx;
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 64;
        source.connect(analyser);
        const bins = new Uint8Array(analyser.frequencyBinCount);
        const tick = () => {
          if (phase() !== "recording") return;
          analyser.getByteFrequencyData(bins);
          const sample = (idx: number) => Math.max(0.2, Math.min(1, (bins[idx] ?? 0) / 180));
          setLevels([sample(2), sample(5), sample(9), sample(13)]);
          rafID = requestAnimationFrame(tick);
        };
        rafID = requestAnimationFrame(tick);
      } catch {
        // Audio metering is decorative; recording still succeeds without it.
      }
    }

    const maxSeconds = serverStatus()?.maxSeconds ?? DEFAULT_MAX_SECONDS;
    const startedAt = Date.now();
    timerID = setInterval(() => {
      const secs = Math.floor((Date.now() - startedAt) / 1000);
      setElapsed(secs);
      if (secs >= maxSeconds) finishRecording();
    }, 250);

    setPhase("recording");
    recorder.start(250);
  }

  async function startStreamingRecording() {
    cancelled = false;
    streamReady = false;
    streamCommitting = false;
    emittedAnyFinal = false;
    clearInterim();
    setNotice("");
    setElapsed(0);

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (cause) {
      stopTimersAndAudio();
      setPhase("idle");
      showError(micAccessErrorMessage(cause));
      return;
    }

    if (cancelled) {
      for (const track of stream.getTracks()) track.stop();
      setPhase("idle");
      return;
    }

    mediaStream = stream;
    setPhase("connecting");

    const fallbackToBatch = () => {
      streamingDisabledForSession = true;
      closeStreamSocket(false);
      stopPcmCapture();
      if (timerID) {
        clearInterval(timerID);
        timerID = undefined;
      }
      clearInterim();
      const retainedStream = mediaStream;
      if (retainedStream && useServerSTT() && !cancelled) {
        try {
          beginMediaRecorderWithStream(retainedStream);
          return;
        } catch {
          // Fall through to clean error reporting if MediaRecorder also fails.
        }
      }
      stopTimersAndAudio();
      setPhase("idle");
      if (!cancelled) showError(t("voice.errServiceUnreachable"));
    };

    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const wsURL = new URL(`${proto}//${window.location.host}/api/voice/stream`);
    const langPref = dictationLanguagePreference();
    if (langPref !== "auto") {
      wsURL.searchParams.set("language", langPref);
    }
    if (props.contextHint) {
      wsURL.searchParams.set("prompt", props.contextHint);
    }

    let ws: WebSocket;
    try {
      ws = new WebSocket(wsURL.toString());
    } catch {
      fallbackToBatch();
      return;
    }

    ws.binaryType = "arraybuffer";
    streamSocket = ws;

    handshakeTimer = setTimeout(() => {
      if (streamSocket === ws && !streamReady) {
        fallbackToBatch();
      }
    }, STREAM_HANDSHAKE_TIMEOUT_MS);

    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    ws.onmessage = (event) => {
      if (streamSocket !== ws || typeof event.data !== "string") return;
      let msg: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(event.data);
        if (!parsed || typeof parsed !== "object") return;
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }

      switch (msg["type"]) {
        case "ready": {
          if (handshakeTimer) {
            clearTimeout(handshakeTimer);
            handshakeTimer = undefined;
          }
          if (cancelled) {
            closeStreamSocket(true);
            stopTimersAndAudio();
            setPhase("idle");
            return;
          }
          streamReady = true;
          void startPcmStreamCapture(stream, {
            onChunk: (pcm16) => {
              if (
                streamSocket === ws &&
                ws.readyState === WebSocket.OPEN &&
                !streamCommitting &&
                !cancelled
              ) {
                ws.send(pcm16);
              }
            },
            onLevels: (nextLevels) => {
              if (!reducedMotion && phase() === "recording") {
                setLevels(nextLevels);
              }
            },
          })
            .then((handle) => {
              if (streamSocket !== ws || cancelled || streamCommitting) {
                handle.stop();
                return;
              }
              pcmCapture = handle;
              const maxSeconds = serverStatus()?.maxSeconds ?? DEFAULT_MAX_SECONDS;
              const startedAt = Date.now();
              timerID = setInterval(() => {
                const secs = Math.floor((Date.now() - startedAt) / 1000);
                setElapsed(secs);
                if (secs >= maxSeconds) finishRecording();
              }, 250);
              setPhase("recording");
            })
            .catch(() => {
              if (streamSocket === ws) fallbackToBatch();
            });
          break;
        }
        case "delta": {
          if (cancelled) return;
          const itemId =
            typeof msg["itemId"] === "string" && msg["itemId"] ? msg["itemId"] : "default";
          const text = typeof msg["text"] === "string" ? msg["text"] : "";
          if (!text) return;
          interimByItem.set(itemId, `${interimByItem.get(itemId) ?? ""}${text}`);
          const preview = [...interimByItem.values()].join(" ").trim();
          setLocalInterim(preview);
          props.onInterim?.(preview);
          break;
        }
        case "final": {
          if (cancelled) return;
          const itemId =
            typeof msg["itemId"] === "string" && msg["itemId"] ? msg["itemId"] : "default";
          const text = typeof msg["text"] === "string" ? msg["text"].trim() : "";
          interimByItem.delete(itemId);
          const remaining = [...interimByItem.values()].join(" ").trim();
          setLocalInterim(remaining);
          props.onInterim?.(remaining);
          if (text) {
            emittedAnyFinal = true;
            props.onTranscript(text);
          }
          break;
        }
        case "done": {
          const hadFinal = emittedAnyFinal;
          const wasCancelled = cancelled;
          closeStreamSocket(false);
          stopTimersAndAudio();
          clearInterim();
          setPhase("idle");
          if (!wasCancelled && !hadFinal) {
            showError(t("voice.errNoSpeech"));
          }
          break;
        }
        case "error": {
          const code = typeof msg["code"] === "string" ? msg["code"] : undefined;
          const message = typeof msg["message"] === "string" ? msg["message"] : undefined;
          if (!streamReady) {
            if (code === "voice.stream_busy") {
              closeStreamSocket(false);
              stopTimersAndAudio();
              clearInterim();
              setPhase("idle");
              if (!cancelled) showError(translateErrorCode(code, message));
              return;
            }
            fallbackToBatch();
            return;
          }
          closeStreamSocket(false);
          stopTimersAndAudio();
          clearInterim();
          setPhase("idle");
          if (!cancelled) {
            showError(translateErrorCode(code, message || t("voice.errStreamDisconnected")));
          }
          break;
        }
        default:
          break;
      }
    };

    ws.onerror = () => {
      if (streamSocket !== ws) return;
      if (!streamReady && !cancelled) {
        fallbackToBatch();
      }
    };

    ws.onclose = () => {
      if (streamSocket !== ws) return;
      const wasReady = streamReady;
      const wasCommitting = streamCommitting;
      const hadFinal = emittedAnyFinal;
      const wasCancelled = cancelled;
      clearStreamTimers();
      streamSocket = undefined;
      streamReady = false;
      streamCommitting = false;

      if (wasCancelled) {
        stopTimersAndAudio();
        clearInterim();
        setPhase("idle");
        return;
      }

      if (!wasReady) {
        fallbackToBatch();
        return;
      }

      stopTimersAndAudio();
      clearInterim();
      setPhase("idle");

      if (wasCommitting) {
        if (!hadFinal) showError(t("voice.errNoSpeech"));
      } else {
        showError(t("voice.errStreamDisconnected"));
      }
    };
  }

  async function startServerRecording() {
    cancelled = false;
    chunks = [];
    setNotice("");
    setElapsed(0);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (cancelled) {
        for (const track of stream.getTracks()) track.stop();
        setPhase("idle");
        return;
      }
      beginMediaRecorderWithStream(stream);
    } catch (cause) {
      stopTimersAndAudio();
      setPhase("idle");
      showError(micAccessErrorMessage(cause));
    }
  }

  async function uploadForTranscription(blob: Blob) {
    const maxBytes = serverStatus()?.maxBytes ?? 10 * 1024 * 1024;
    if (blob.size > maxBytes) {
      setPhase("idle");
      showError(t("voice.errClipTooLarge"));
      return;
    }
    setPhase("transcribing");
    try {
      const form = new FormData();
      const extension = blob.type.includes("mp4")
        ? "m4a"
        : blob.type.includes("ogg")
          ? "ogg"
          : "webm";
      form.append("file", blob, `dictation.${extension}`);
      const langPref = dictationLanguagePreference();
      if (langPref !== "auto") {
        form.append("language", langPref);
      }
      if (props.contextHint) {
        form.append("prompt", props.contextHint);
      }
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
        showError(
          translateErrorCode(payload?.code, payload?.error || t("voice.errCouldNotTranscribe")),
        );
        return;
      }
      const text = payload?.text?.trim() ?? "";
      if (text) props.onTranscript(text);
      else showError(t("voice.errNoSpeech"));
    } catch {
      showError(t("voice.errServiceUnreachable"));
    } finally {
      setPhase("idle");
    }
  }

  function startBrowserSpeech() {
    const Ctor = resolveSpeechRecognition();
    if (!Ctor) return;
    cancelled = false;
    speechFinalBuffer = "";
    clearInterim();
    setNotice("");
    setElapsed(0);

    const instance = new Ctor();
    instance.continuous = true;
    instance.interimResults = true;
    instance.lang = resolveBrowserSpeechLanguage();

    instance.onresult = (event) => {
      if (cancelled) return;
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const res = event.results[i];
        const piece = res?.[0]?.transcript ?? "";
        if (!piece) continue;
        if (res?.isFinal) {
          speechFinalBuffer = speechFinalBuffer
            ? `${speechFinalBuffer} ${piece.trim()}`
            : piece.trim();
        } else {
          interim += piece;
        }
      }
      const preview = [speechFinalBuffer, interim.trim()].filter(Boolean).join(" ");
      setLocalInterim(preview);
      props.onInterim?.(preview);
    };

    instance.onerror = (event) => {
      stopTimersAndAudio();
      recognition = undefined;
      clearInterim();
      setPhase("idle");
      if (!cancelled) showError(speechErrorMessage(event?.error));
    };

    instance.onend = () => {
      stopTimersAndAudio();
      recognition = undefined;
      const committed = speechFinalBuffer.trim();
      speechFinalBuffer = "";
      clearInterim();
      setPhase("idle");
      if (!cancelled && committed) props.onTranscript(committed);
    };

    const startedAt = Date.now();
    timerID = setInterval(() => {
      setElapsed(Math.floor((Date.now() - startedAt) / 1000));
    }, 500);

    recognition = instance;
    setPhase("recording");
    try {
      instance.start();
    } catch {
      stopTimersAndAudio();
      recognition = undefined;
      setPhase("idle");
      showError(t("voice.errCouldNotStart"));
    }
  }

  function start() {
    if (props.disabled || phase() !== "idle") return;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(VOICE_CLAIM_EVENT, { detail: instanceID }));
    }
    if (useStreamingSTT()) void startStreamingRecording();
    else if (useServerSTT()) void startServerRecording();
    else startBrowserSpeech();
  }

  function finishRecording() {
    if (phase() !== "recording") return;
    cancelled = false;
    if (streamSocket) {
      streamCommitting = true;
      stopTimersAndAudio();
      const ws = streamSocket;
      if (ws.readyState === WebSocket.OPEN) {
        setPhase("transcribing");
        try {
          ws.send(JSON.stringify({ type: "commit" }));
        } catch {
          const hadFinal = emittedAnyFinal;
          closeStreamSocket(false);
          clearInterim();
          setPhase("idle");
          if (!hadFinal) showError(t("voice.errNoSpeech"));
          return;
        }
        commitTimer = setTimeout(() => {
          if (streamSocket !== ws) return;
          const hadFinal = emittedAnyFinal;
          closeStreamSocket(false);
          clearInterim();
          setPhase("idle");
          if (!hadFinal) showError(t("voice.errNoSpeech"));
        }, STREAM_COMMIT_FALLBACK_MS);
      } else {
        const hadFinal = emittedAnyFinal;
        closeStreamSocket(false);
        clearInterim();
        setPhase("idle");
        if (!hadFinal) showError(t("voice.errNoSpeech"));
      }
      return;
    }
    if (mediaRecorder && mediaRecorder.state !== "inactive") {
      mediaRecorder.stop();
    } else if (recognition) {
      recognition.stop();
    }
  }

  function cancelRecording() {
    if (phase() !== "recording" && phase() !== "connecting") return;
    cancelled = true;
    speechFinalBuffer = "";
    clearInterim();
    if (streamSocket || phase() === "connecting") {
      closeStreamSocket(true);
      stopTimersAndAudio();
      setPhase("idle");
      return;
    }
    if (mediaRecorder && mediaRecorder.state !== "inactive") {
      mediaRecorder.stop();
    } else if (recognition) {
      recognition.abort?.();
      recognition.stop();
      stopTimersAndAudio();
      recognition = undefined;
      setPhase("idle");
    }
  }

  return (
    <Show when={supported()}>
      <div
        class={`voice-input-control relative inline-flex flex-none items-center${props.compact ? " is-compact" : ""}`}
        data-phase={phase()}
      >
        <Show when={phase() === "idle"}>
          <button
            type="button"
            class="voice-trigger-button inline-grid size-[var(--control-height)] min-h-[var(--control-height)] min-w-[var(--control-height)] cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-muted shadow-none transition-[background-color,color] duration-150 ease-standard hover:not-disabled:bg-[color-mix(in_srgb,var(--color-ink)_7%,transparent)] hover:not-disabled:text-ink disabled:cursor-default disabled:opacity-45 [&_svg]:size-4"
            aria-label={t("voice.ariaInput")}
            title={
              useStreamingSTT()
                ? t("voice.titleStream")
                : useServerSTT()
                  ? t("voice.titleCluster")
                  : t("voice.titleBrowser")
            }
            disabled={props.disabled}
            onClick={start}
          >
            <Icon name="mic" />
          </button>
        </Show>

        <Show when={phase() === "connecting"}>
          <span
            class="voice-transcribing-pill inline-flex h-[var(--control-height)] items-center whitespace-nowrap rounded-pill bg-accent px-2.5 font-sans text-xs font-medium leading-none text-river-deep"
            role="status"
            aria-live="polite"
          >
            {t("voice.connecting")}
          </span>
        </Show>

        <Show when={phase() === "recording"}>
          <fieldset
            class="voice-recording-pill m-0 inline-flex h-[var(--control-height)] items-center gap-1.5 rounded-pill border border-line-danger bg-danger-surface py-0 pr-1 pl-2 font-mono text-xs font-medium leading-none text-danger"
            aria-label={t("voice.ariaRecordingControls")}
          >
            <span
              class="voice-live-dot size-1.5 flex-none animate-pulse rounded-full bg-danger motion-reduce:animate-none"
              aria-hidden="true"
            />
            <span
              class="voice-bars inline-flex h-3.5 items-center gap-0.5 [&>span]:block [&>span]:w-0.5 [&>span]:h-[calc(4px+10px*var(--bar-level,0.3))] [&>span]:rounded-full [&>span]:bg-current [&>span]:transition-[height] [&>span]:duration-75 [&>span]:ease-linear motion-reduce:[&>span]:transition-none"
              aria-hidden="true"
            >
              <span style={{ "--bar-level": String(levels()[0]) }} />
              <span style={{ "--bar-level": String(levels()[1]) }} />
              <span style={{ "--bar-level": String(levels()[2]) }} />
              <span style={{ "--bar-level": String(levels()[3]) }} />
            </span>
            <span class="voice-timer min-w-7 tabular-nums text-ink" aria-live="off">
              {formatDuration(elapsed())}
            </span>
            <button
              type="button"
              class="voice-pill-action voice-pill-cancel inline-grid size-6 min-h-6 min-w-6 cursor-pointer place-items-center rounded-full border-0 bg-transparent p-0 text-ink-muted shadow-none hover:bg-[color-mix(in_srgb,var(--color-ink)_9%,transparent)] hover:text-ink [&_svg]:size-[13px]"
              aria-label={t("voice.ariaCancel")}
              title={t("voice.cancelTitle")}
              onClick={cancelRecording}
            >
              <Icon name="close" />
            </button>
            <button
              type="button"
              class="voice-pill-action voice-pill-done inline-grid size-6 min-h-6 min-w-6 cursor-pointer place-items-center rounded-full border-0 bg-river-deep p-0 text-ink-inverse shadow-none hover:brightness-105 [&_svg]:size-[13px]"
              aria-label={t("voice.ariaStopAndTranscribe")}
              title={t("voice.doneTitle")}
              onClick={finishRecording}
            >
              <Icon name="check" />
            </button>
          </fieldset>
        </Show>

        <Show when={phase() === "transcribing"}>
          <span
            class="voice-transcribing-pill inline-flex h-[var(--control-height)] items-center whitespace-nowrap rounded-pill bg-accent px-2.5 font-sans text-xs font-medium leading-none text-river-deep"
            role="status"
            aria-live="polite"
          >
            {t("voice.transcribing")}
          </span>
        </Show>

        <Show when={!props.onInterim && localInterim()}>
          {(preview) => (
            <span
              class="voice-interim-pill pointer-events-none absolute right-0 bottom-[calc(100%+6px)] z-[var(--layer-menu)] max-w-[min(320px,80vw)] truncate rounded-sm border border-line-subtle bg-popover px-2.5 py-1 font-sans text-xs italic leading-[1.4] text-ink-muted shadow-float [backdrop-filter:var(--backdrop-popover)]"
              role="status"
              aria-live="polite"
              aria-label={t("voice.ariaLiveTranscript")}
            >
              {preview()}
            </span>
          )}
        </Show>

        <Show when={notice()}>
          {(message) => (
            <span
              class="voice-error-toast absolute right-0 bottom-[calc(100%+6px)] z-[var(--layer-menu)] max-w-[min(280px,78vw)] whitespace-normal rounded-sm border border-line-danger bg-popover px-2.5 py-1.5 font-sans text-xs font-medium leading-[1.4] text-danger shadow-float [backdrop-filter:var(--backdrop-popover)]"
              role="status"
              aria-live="polite"
            >
              {message()}
            </span>
          )}
        </Show>
      </div>
    </Show>
  );
}
