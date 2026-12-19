import { createStore, onSettled } from "solid-js";
import { resolvedLocale, t, translateErrorCode } from "../../app/i18n/client";
import { createChangeEffect } from "../../app/realtime/reads";

function tryIgnore(fn: () => void): void {
  try {
    fn();
  } catch {
    // Teardown/audio calls may throw if already closed or disconnected.
  }
}

const prefersReducedMotion = (): boolean =>
  typeof window !== "undefined" &&
  window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

type SpeechRec = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult:
    | ((e: {
        resultIndex: number;
        results: {
          length: number;
          [i: number]:
            | { isFinal: boolean; [j: number]: { transcript: string } | undefined }
            | undefined;
        };
      }) => void)
    | null;
  onerror: ((e: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort?(): void;
};

type VoiceServerStatus = {
  available: boolean;
  mode: "cluster" | "external" | "none";
  maxBytes: number;
  maxSeconds: number;
};

type VoicePhase = "idle" | "recording" | "transcribing";
type VoiceAudioLevels = readonly [number, number, number, number];

const VOICE_CLAIM_EVENT = "kabiro:voice-claim";
const DEFAULT_LEVELS: VoiceAudioLevels = [0.25, 0.45, 0.35, 0.25];
const DEFAULT_MAX_SECONDS = 180;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const AUDIO_CONSTRAINTS: MediaStreamConstraints = {
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
};
const OFFLINE_STATUS: VoiceServerStatus = {
  available: false,
  mode: "none",
  maxBytes: DEFAULT_MAX_BYTES,
  maxSeconds: DEFAULT_MAX_SECONDS,
};
const SPEECH_ERR: Readonly<Record<string, string>> = {
  "not-allowed": "voice.errPermissionDenied",
  "service-not-allowed": "voice.errPermissionDenied",
  "audio-capture": "voice.errNoMicrophone",
  "no-speech": "voice.errNoSpeech",
  network: "voice.errBrowserUnavailable",
};
const MIC_ERR: Readonly<Record<string, string>> = {
  NotAllowedError: "voice.errPermissionDenied",
  NotFoundError: "voice.errNoMicrophone",
};

let cachedStatus: Promise<VoiceServerStatus> | undefined;

function fetchVoiceServerStatus(): Promise<VoiceServerStatus> {
  if (typeof window === "undefined") return Promise.resolve(OFFLINE_STATUS);
  cachedStatus ??= fetch("/api/voice/status", { credentials: "same-origin", cache: "no-store" })
    .then(async (res) => {
      if (!res.ok) throw new Error("Voice status unavailable");
      const d = (await res.json()) as Partial<VoiceServerStatus>;
      return {
        available: Boolean(d.available),
        mode: d.mode === "cluster" || d.mode === "external" ? d.mode : ("none" as const),
        maxBytes: typeof d.maxBytes === "number" ? d.maxBytes : DEFAULT_MAX_BYTES,
        maxSeconds: typeof d.maxSeconds === "number" ? d.maxSeconds : DEFAULT_MAX_SECONDS,
      };
    })
    .catch(() => {
      cachedStatus = undefined;
      return OFFLINE_STATUS;
    });
  return cachedStatus;
}

function resolveSpeechRecognition(): (new () => SpeechRec) | undefined {
  if (typeof window === "undefined") return undefined;
  const win = window as unknown as {
    SpeechRecognition?: new () => SpeechRec;
    webkitSpeechRecognition?: new () => SpeechRec;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition;
}

export const formatVoiceDuration = (seconds: number): string =>
  `${Math.floor(seconds / 60)}:${seconds % 60 < 10 ? "0" : ""}${seconds % 60}`;

const selectAudioMimeType = (): string =>
  typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function"
    ? "audio/webm"
    : (["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"].find((c) =>
        MediaRecorder.isTypeSupported(c),
      ) ?? "");

function startElapsedTicker(
  intervalMs: number,
  onElapsed: (seconds: number) => void,
  limit?: { maxSeconds: number; onReached: () => void },
): () => void {
  const startedAt = Date.now();
  const id = setInterval(() => {
    const secs = Math.floor((Date.now() - startedAt) / 1000);
    onElapsed(secs);
    if (limit && secs >= limit.maxSeconds) limit.onReached();
  }, intervalMs);
  return () => clearInterval(id);
}

export function useVoiceDictation(opts: {
  disabled: () => boolean | undefined;
  contextHint: () => string | undefined;
  onTranscript: (text: string) => void;
  onInterim?: (text: string) => void;
  onStateChange?: (active: boolean) => void;
}) {
  const [state, setState] = createStore<{
    serverStatus: VoiceServerStatus | undefined;
    caps: { speech: boolean; recorder: boolean };
    phase: VoicePhase;
    elapsed: number;
    levels: VoiceAudioLevels;
    localInterim: string;
    notice: string;
  }>({
    serverStatus: undefined,
    caps: { speech: false, recorder: false },
    phase: "idle",
    elapsed: 0,
    levels: DEFAULT_LEVELS,
    localInterim: "",
    notice: "",
  });

  const instanceID = crypto.randomUUID();
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let mediaRecorder: MediaRecorder | undefined;
  let mediaStream: MediaStream | undefined;
  let audioContext: AudioContext | undefined;
  let rafID: number | undefined;
  let stopElapsed: (() => void) | undefined;
  let recognition: SpeechRec | undefined;
  let chunks: Blob[] = [];
  let cancelled = false;
  let speechFinalBuffer = "";

  const useServerSTT = () => Boolean(state.serverStatus?.available && state.caps.recorder);
  const supported = () => useServerSTT() || state.caps.speech;
  const triggerTitle = () => t(useServerSTT() ? "voice.titleCluster" : "voice.titleBrowser");

  const emitInterim = (text: string) => {
    setState((s) => {
      s.localInterim = text;
    });
    opts.onInterim?.(text);
  };
  const setPhase = (next: VoicePhase) => {
    const prevActive = state.phase !== "idle";
    setState((s) => {
      s.phase = next;
    });
    const nextActive = next !== "idle";
    if (prevActive !== nextActive) opts.onStateChange?.(nextActive);
  };
  const showError = (message: string) => {
    setState((s) => {
      s.notice = message;
    });
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      noticeTimer = undefined;
      setState((s) => {
        s.notice = "";
      });
    }, 5_000);
  };

  function stopTimersAndAudio() {
    stopElapsed?.();
    stopElapsed = undefined;
    if (rafID !== undefined) cancelAnimationFrame(rafID);
    rafID = undefined;
    for (const tr of mediaStream?.getTracks() ?? []) tr.stop();
    mediaStream = undefined;
    if (audioContext) void audioContext.close().catch(() => {});
    audioContext = undefined;
  }

  function resetToIdle(errorMessage?: string) {
    stopTimersAndAudio();
    emitInterim("");
    setPhase("idle");
    if (errorMessage && !cancelled) showError(errorMessage);
  }

  async function requestMicrophone(): Promise<MediaStream | undefined> {
    try {
      const stream = await navigator.mediaDevices.getUserMedia(AUDIO_CONSTRAINTS);
      if (!cancelled) return stream;
      for (const tr of stream.getTracks()) tr.stop();
      setPhase("idle");
      return undefined;
    } catch (cause) {
      const name = cause instanceof Error ? cause.name : "";
      resetToIdle(t((MIC_ERR[name] ?? "voice.errMicAccess") as "voice.errMicAccess"));
      return undefined;
    }
  }

  async function uploadForTranscription(blob: Blob) {
    if (blob.size > (state.serverStatus?.maxBytes ?? DEFAULT_MAX_BYTES)) {
      setPhase("idle");
      return showError(t("voice.errClipTooLarge"));
    }
    setPhase("transcribing");
    try {
      const form = new FormData();
      const ext = blob.type.includes("mp4") ? "m4a" : blob.type.includes("ogg") ? "ogg" : "webm";
      form.append("file", blob, `dictation.${ext}`);
      const hint = opts.contextHint();
      if (hint) form.append("prompt", hint);
      const res = await fetch("/api/voice/transcribe", {
        method: "POST",
        credentials: "same-origin",
        body: form,
      });
      const payload = (await res.json().catch(() => null)) as {
        text?: string;
        error?: string;
        code?: string;
      } | null;
      if (!res.ok)
        return showError(
          translateErrorCode(payload?.code, payload?.error || t("voice.errCouldNotTranscribe")),
        );
      const text = payload?.text?.trim() ?? "";
      if (text) opts.onTranscript(text);
      else showError(t("voice.errNoSpeech"));
    } catch {
      showError(t("voice.errServiceUnreachable"));
    } finally {
      setPhase("idle");
    }
  }

  function beginMediaRecorder(stream: MediaStream) {
    chunks = [];
    mediaStream = stream;
    const mimeType = selectAudioMimeType();
    const rec = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    mediaRecorder = rec;
    rec.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };
    rec.onstop = () => {
      stopTimersAndAudio();
      const recorded = chunks;
      chunks = [];
      mediaRecorder = undefined;
      if (cancelled || recorded.length === 0) return setPhase("idle");
      void uploadForTranscription(
        new Blob(recorded, { type: rec.mimeType || mimeType || "audio/webm" }),
      );
    };
    if (!prefersReducedMotion() && typeof AudioContext !== "undefined") {
      tryIgnore(() => {
        const ctx = new AudioContext();
        audioContext = ctx;
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 64;
        ctx.createMediaStreamSource(stream).connect(analyser);
        const bins = new Uint8Array(analyser.frequencyBinCount);
        const tick = () => {
          if (state.phase !== "recording") return;
          analyser.getByteFrequencyData(bins);
          const s = (idx: number) => Math.max(0.2, Math.min(1, (bins[idx] ?? 0) / 180));
          setState((st) => {
            st.levels = [s(2), s(5), s(9), s(13)];
          });
          rafID = requestAnimationFrame(tick);
        };
        rafID = requestAnimationFrame(tick);
      });
    }
    stopElapsed = startElapsedTicker(
      250,
      (secs) =>
        setState((s) => {
          s.elapsed = secs;
        }),
      {
        maxSeconds: state.serverStatus?.maxSeconds ?? DEFAULT_MAX_SECONDS,
        onReached: finish,
      },
    );
    setPhase("recording");
    rec.start(250);
  }

  const resetStart = () => {
    cancelled = false;
    setState((s) => {
      s.notice = "";
      s.elapsed = 0;
    });
  };

  function startBrowserSpeech() {
    const Ctor = resolveSpeechRecognition();
    if (!Ctor) return;
    resetStart();
    speechFinalBuffer = "";
    emitInterim("");
    const instance = new Ctor();
    instance.continuous = true;
    instance.interimResults = true;
    instance.lang =
      resolvedLocale() === "de"
        ? "de-DE"
        : (typeof navigator !== "undefined" && navigator.language) || "en-US";
    instance.onresult = (event) => {
      if (cancelled) return;
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const res = event.results[i];
        const piece = res?.[0]?.transcript ?? "";
        if (!piece) continue;
        if (res?.isFinal)
          speechFinalBuffer = speechFinalBuffer
            ? `${speechFinalBuffer} ${piece.trim()}`
            : piece.trim();
        else interim += piece;
      }
      emitInterim([speechFinalBuffer, interim.trim()].filter(Boolean).join(" "));
    };
    const endSpeech = (errorCode?: string) => {
      recognition = undefined;
      const committed = speechFinalBuffer.trim();
      speechFinalBuffer = "";
      resetToIdle(
        errorCode !== undefined
          ? t(
              (SPEECH_ERR[errorCode] ??
                "voice.errStoppedUnexpectedly") as "voice.errStoppedUnexpectedly",
            )
          : undefined,
      );
      if (!cancelled && errorCode === undefined && committed) opts.onTranscript(committed);
    };
    instance.onerror = (e) => endSpeech(e?.error ?? "");
    instance.onend = () => endSpeech();
    stopElapsed = startElapsedTicker(500, (secs) =>
      setState((s) => {
        s.elapsed = secs;
      }),
    );
    recognition = instance;
    setPhase("recording");
    try {
      instance.start();
    } catch {
      recognition = undefined;
      resetToIdle(t("voice.errCouldNotStart"));
    }
  }

  function finish() {
    if (state.phase !== "recording") return;
    cancelled = false;
    if (mediaRecorder && mediaRecorder.state !== "inactive") mediaRecorder.stop();
    else recognition?.stop();
  }

  function teardownAll() {
    cancelled = true;
    emitInterim("");
    stopTimersAndAudio();
    tryIgnore(() => {
      if (mediaRecorder && mediaRecorder.state !== "inactive") mediaRecorder.stop();
    });
    mediaRecorder = undefined;
    tryIgnore(() => {
      recognition?.abort?.();
      recognition?.stop();
    });
    recognition = undefined;
  }

  function cancel() {
    if (state.phase !== "recording") return;
    cancelled = true;
    speechFinalBuffer = "";
    emitInterim("");
    if (mediaRecorder && mediaRecorder.state !== "inactive") return mediaRecorder.stop();
    teardownAll();
    setPhase("idle");
  }

  function start() {
    if (opts.disabled() || state.phase !== "idle" || !supported()) return;
    if (typeof window !== "undefined")
      window.dispatchEvent(new CustomEvent(VOICE_CLAIM_EVENT, { detail: instanceID }));
    if (useServerSTT()) {
      resetStart();
      chunks = [];
      void requestMicrophone().then((stream) => {
        if (stream) beginMediaRecorder(stream);
      });
    } else startBrowserSpeech();
  }

  onSettled(() => {
    let active = true;
    setState((s) => {
      s.caps = {
        speech: Boolean(resolveSpeechRecognition()),
        recorder:
          typeof window !== "undefined" &&
          typeof MediaRecorder !== "undefined" &&
          Boolean(navigator.mediaDevices?.getUserMedia),
      };
    });
    void fetchVoiceServerStatus().then((status) => {
      if (active)
        setState((s) => {
          s.serverStatus = status;
        });
    });
    return () => {
      active = false;
      if (noticeTimer) clearTimeout(noticeTimer);
      teardownAll();
    };
  });

  createChangeEffect(
    () => state.phase === "recording",
    (active) => {
      if (!active || typeof window === "undefined") return;
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        cancel();
      };
      const onClaim = (e: Event) => {
        if ((e as CustomEvent<string>).detail !== instanceID) cancel();
      };
      window.addEventListener("keydown", onKeyDown, true);
      window.addEventListener(VOICE_CLAIM_EVENT, onClaim);
      return () => {
        window.removeEventListener("keydown", onKeyDown, true);
        window.removeEventListener(VOICE_CLAIM_EVENT, onClaim);
      };
    },
  );

  return {
    phase: () => state.phase,
    elapsed: () => state.elapsed,
    levels: () => state.levels,
    localInterim: () => state.localInterim,
    notice: () => state.notice,
    supported,
    triggerTitle,
    start,
    finish,
    cancel,
    toggle() {
      if (state.phase === "idle") start();
      else if (state.phase === "recording") finish();
    },
  };
}
