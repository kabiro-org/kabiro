import { createSignal, onSettled } from "solid-js";
import { resolvedLocale, t, translateErrorCode } from "../../app/i18n/client";

type SpeechRec = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult:
    | ((e: {
        resultIndex: number;
        results: ArrayLike<{ isFinal: boolean; [j: number]: { transcript: string } | undefined }>;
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

const DEFAULT_LEVELS = [0.25, 0.45, 0.35, 0.25] as const;
const DEFAULT_MAX_SECONDS = 180;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const OFFLINE: VoiceServerStatus = {
  available: false,
  mode: "none",
  maxBytes: DEFAULT_MAX_BYTES,
  maxSeconds: DEFAULT_MAX_SECONDS,
};
const SPEECH_ERR: Record<string, string> = {
  "not-allowed": "voice.errPermissionDenied",
  "service-not-allowed": "voice.errPermissionDenied",
  "audio-capture": "voice.errNoMicrophone",
  "no-speech": "voice.errNoSpeech",
  network: "voice.errBrowserUnavailable",
};
const MIC_ERR: Record<string, string> = {
  NotAllowedError: "voice.errPermissionDenied",
  NotFoundError: "voice.errNoMicrophone",
};

let cachedStatus: Promise<VoiceServerStatus> | undefined;

function fetchVoiceServerStatus(): Promise<VoiceServerStatus> {
  if (typeof window === "undefined") return Promise.resolve(OFFLINE);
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
      return OFFLINE;
    });
  return cachedStatus;
}

const resolveSpeechRec = (): (new () => SpeechRec) | undefined => {
  if (typeof window === "undefined") return undefined;
  const w = window as unknown as {
    SpeechRecognition?: new () => SpeechRec;
    webkitSpeechRecognition?: new () => SpeechRec;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
};

export function useVoiceDictation(opts: {
  disabled: () => boolean | undefined;
  contextHint: () => string | undefined;
  onTranscript: (text: string) => void;
  onInterim?: (text: string) => void;
  onStateChange?: (active: boolean) => void;
}) {
  const [serverStatus, setServerStatus] = createSignal<VoiceServerStatus>();
  const [caps, setCaps] = createSignal({ speech: false, recorder: false });
  const [phase, setPhaseRaw] = createSignal<"idle" | "recording" | "transcribing">("idle");
  const [levels, setLevels] =
    createSignal<readonly [number, number, number, number]>(DEFAULT_LEVELS);
  const [localInterim, setLocalInterim] = createSignal("");
  const [notice, setNotice] = createSignal("");

  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  let recorder: MediaRecorder | undefined;
  let stream: MediaStream | undefined;
  let audioContext: AudioContext | undefined;
  let rafID: number | undefined;
  let recognition: SpeechRec | undefined;
  let chunks: Blob[] = [];
  let cancelled = false;
  let finalBuf = "";
  let stopEsc: (() => void) | undefined;

  const useServerSTT = () => Boolean(serverStatus()?.available && caps().recorder);
  const supported = () => useServerSTT() || caps().speech;
  const emitInterim = (text: string) => {
    setLocalInterim(text);
    opts.onInterim?.(text);
  };
  const showError = (message: string) => {
    setNotice(message);
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => setNotice(""), 5_000);
  };
  const setPhase = (next: "idle" | "recording" | "transcribing") => {
    const prevActive = phase() !== "idle";
    stopEsc?.();
    if (next === "recording" && typeof window !== "undefined") {
      const onKey = (e: KeyboardEvent) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        cancel();
      };
      window.addEventListener("keydown", onKey, true);
      stopEsc = () => {
        window.removeEventListener("keydown", onKey, true);
        stopEsc = undefined;
      };
    }
    setPhaseRaw(next);
    if (prevActive !== (next !== "idle")) opts.onStateChange?.(next !== "idle");
  };
  const stopAudio = () => {
    clearTimeout(maxTimer);
    maxTimer = undefined;
    if (rafID !== undefined) cancelAnimationFrame(rafID);
    rafID = undefined;
    if (audioContext) void audioContext.close().catch(() => {});
    audioContext = undefined;
    setLevels(DEFAULT_LEVELS);
    for (const tr of stream?.getTracks() ?? []) tr.stop();
    stream = undefined;
  };
  const startMeter = (s: MediaStream) => {
    setLevels(DEFAULT_LEVELS);
    if (
      typeof AudioContext === "undefined" ||
      (typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches)
    )
      return;
    try {
      const ctx = new AudioContext();
      audioContext = ctx;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 64;
      ctx.createMediaStreamSource(s).connect(analyser);
      const bins = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        if (phase() !== "recording") return;
        analyser.getByteFrequencyData(bins);
        const bar = (idx: number) => Math.max(0.2, Math.min(1, (bins[idx] ?? 0) / 180));
        setLevels([bar(2), bar(5), bar(9), bar(13)]);
        rafID = requestAnimationFrame(tick);
      };
      rafID = requestAnimationFrame(tick);
    } catch {}
  };
  const resetToIdle = (errorMessage?: string) => {
    stopAudio();
    emitInterim("");
    setPhase("idle");
    if (errorMessage && !cancelled) showError(errorMessage);
  };

  async function upload(blob: Blob) {
    if (blob.size > (serverStatus()?.maxBytes ?? DEFAULT_MAX_BYTES))
      return resetToIdle(t("voice.errClipTooLarge"));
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
      const data = (await res.json().catch(() => null)) as {
        text?: string;
        error?: string;
        code?: string;
      } | null;
      if (!res.ok)
        return showError(
          translateErrorCode(data?.code, data?.error || t("voice.errCouldNotTranscribe")),
        );
      const text = data?.text?.trim() ?? "";
      if (text) opts.onTranscript(text);
      else showError(t("voice.errNoSpeech"));
    } catch {
      showError(t("voice.errServiceUnreachable"));
    } finally {
      setPhase("idle");
    }
  }

  function startBrowserSpeech() {
    const Ctor = resolveSpeechRec();
    if (!Ctor) return;
    cancelled = false;
    finalBuf = "";
    setNotice("");
    emitInterim("");
    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang =
      resolvedLocale() === "de"
        ? "de-DE"
        : (typeof navigator !== "undefined" && navigator.language) || "en-US";
    rec.onresult = (ev) => {
      if (cancelled) return;
      let interim = "";
      for (let i = ev.resultIndex; i < ev.results.length; i += 1) {
        const r = ev.results[i];
        const piece = r?.[0]?.transcript ?? "";
        if (!piece) continue;
        if (r?.isFinal) finalBuf = finalBuf ? `${finalBuf} ${piece.trim()}` : piece.trim();
        else interim += piece;
      }
      emitInterim([finalBuf, interim.trim()].filter(Boolean).join(" "));
    };
    const end = (code?: string) => {
      recognition = undefined;
      const committed = finalBuf.trim();
      finalBuf = "";
      resetToIdle(
        code !== undefined
          ? t(
              (SPEECH_ERR[code] ??
                "voice.errStoppedUnexpectedly") as "voice.errStoppedUnexpectedly",
            )
          : undefined,
      );
      if (!cancelled && code === undefined && committed) opts.onTranscript(committed);
    };
    rec.onerror = (e) => end(e?.error ?? "");
    rec.onend = () => end();
    recognition = rec;
    setPhase("recording");
    try {
      rec.start();
    } catch {
      recognition = undefined;
      resetToIdle(t("voice.errCouldNotStart"));
    }
  }

  function finish() {
    if (phase() !== "recording") return;
    cancelled = false;
    if (recorder && recorder.state !== "inactive") recorder.stop();
    else recognition?.stop();
  }

  function teardown() {
    cancelled = true;
    stopEsc?.();
    emitInterim("");
    stopAudio();
    try {
      if (recorder && recorder.state !== "inactive") recorder.stop();
    } catch {}
    recorder = undefined;
    try {
      recognition?.abort?.();
      recognition?.stop();
    } catch {}
    recognition = undefined;
  }

  function cancel() {
    if (phase() !== "recording") return;
    cancelled = true;
    finalBuf = "";
    emitInterim("");
    if (recorder && recorder.state !== "inactive") return recorder.stop();
    teardown();
    setPhase("idle");
  }

  function start() {
    if (opts.disabled() || phase() !== "idle" || !supported()) return;
    if (!useServerSTT()) return startBrowserSpeech();
    cancelled = false;
    chunks = [];
    setNotice("");
    void navigator.mediaDevices
      .getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      })
      .then((s) => {
        if (cancelled) {
          for (const tr of s.getTracks()) tr.stop();
          return setPhase("idle");
        }
        stream = s;
        const mimeType =
          typeof MediaRecorder !== "undefined" &&
          typeof MediaRecorder.isTypeSupported === "function"
            ? (["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"].find(
                (c) => MediaRecorder.isTypeSupported(c),
              ) ?? "")
            : "audio/webm";
        const recOptions: MediaRecorderOptions = {
          audioBitsPerSecond: 24_000,
          ...(mimeType ? { mimeType } : {}),
        };
        const rec = new MediaRecorder(s, recOptions);
        recorder = rec;
        rec.ondataavailable = (e) => {
          if (e.data.size > 0) chunks.push(e.data);
        };
        rec.onstop = () => {
          stopAudio();
          const recorded = chunks;
          chunks = [];
          recorder = undefined;
          if (cancelled || !recorded.length) return setPhase("idle");
          void upload(new Blob(recorded, { type: rec.mimeType || mimeType || "audio/webm" }));
        };
        maxTimer = setTimeout(finish, (serverStatus()?.maxSeconds ?? DEFAULT_MAX_SECONDS) * 1000);
        setPhase("recording");
        startMeter(s);
        rec.start(250);
      })
      .catch((cause) =>
        resetToIdle(
          t(
            (MIC_ERR[cause instanceof Error ? cause.name : ""] ??
              "voice.errMicAccess") as "voice.errMicAccess",
          ),
        ),
      );
  }

  onSettled(() => {
    let active = true;
    setCaps({
      speech: Boolean(resolveSpeechRec()),
      recorder:
        typeof window !== "undefined" &&
        typeof MediaRecorder !== "undefined" &&
        Boolean(navigator.mediaDevices?.getUserMedia),
    });
    void fetchVoiceServerStatus().then((status) => {
      if (active) setServerStatus(status);
    });
    return () => {
      active = false;
      clearTimeout(noticeTimer);
      teardown();
    };
  });

  return {
    phase,
    levels,
    localInterim,
    notice,
    supported,
    triggerTitle: () => t(useServerSTT() ? "voice.titleCluster" : "voice.titleBrowser"),
    start,
    finish,
    cancel,
    toggle: () => {
      if (phase() === "idle") start();
      else if (phase() === "recording") finish();
    },
  };
}
