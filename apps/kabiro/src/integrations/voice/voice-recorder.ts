import { createSignal, onSettled } from "solid-js";
import { resolvedLocale, t, translateErrorCode } from "../../app/i18n/client";
import { createChangeEffect } from "../../shared/change-effect";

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

const [DEFAULT_MAX_SECONDS, DEFAULT_MAX_BYTES] = [180, 10 * 1024 * 1024];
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
const PREFERRED_MIME = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
  "audio/ogg;codecs=opus",
];
const audioExtension = (mime: string) =>
  mime.includes("mp4") ? "m4a" : mime.includes("ogg") ? "ogg" : "webm";

let cachedStatus: Promise<VoiceServerStatus> | undefined;
function fetchVoiceServerStatus(): Promise<VoiceServerStatus> {
  if (typeof window === "undefined") return Promise.resolve(OFFLINE);
  if (!cachedStatus)
    cachedStatus = fetch("/api/voice/status", { credentials: "same-origin", cache: "no-store" })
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
  type Phase = "idle" | "starting" | "recording" | "transcribing";
  const [phase, setPhaseRaw] = createSignal<Phase>("idle");
  const [localInterim, setLocalInterim] = createSignal("");
  const [notice, setNotice] = createSignal("");

  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  let recorder: MediaRecorder | undefined;
  let stream: MediaStream | undefined;
  let recognition: SpeechRec | undefined;
  let chunks: Blob[] = [];
  let cancelled = false;
  let finalBuf = "";
  let stopEsc: (() => void) | undefined;
  let session: AbortController | undefined;
  let disposed = false;
  const isCurrent = (request: AbortController) =>
    !disposed && !request.signal.aborted && session === request;

  const useServerSTT = () => Boolean(serverStatus()?.available && caps().recorder);
  const supported = () => useServerSTT() || caps().speech;
  const emitInterim = (text: string) => {
    if (disposed) return;
    setLocalInterim(text);
    opts.onInterim?.(text);
  };
  const showError = (msg: string) => {
    if (disposed) return;
    setNotice(msg);
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => setNotice(""), 5_000);
  };
  const stopAudio = () => {
    clearTimeout(maxTimer);
    maxTimer = undefined;
    for (const tr of stream?.getTracks() ?? []) tr.stop();
    stream = undefined;
  };
  const setPhase = (next: Phase) => {
    if (disposed) return;
    stopEsc?.();
    if (next !== "idle" && typeof window !== "undefined") {
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          cancel();
        }
      };
      window.addEventListener("keydown", onKey, true);
      stopEsc = () => {
        window.removeEventListener("keydown", onKey, true);
        stopEsc = undefined;
      };
    }
    setPhaseRaw(next);
  };
  createChangeEffect(
    () => phase() !== "idle",
    (active, previous) => {
      if (!disposed && previous !== undefined && active !== previous) opts.onStateChange?.(active);
    },
  );
  const resetToIdle = (msg?: string) => {
    session = undefined;
    stopAudio();
    emitInterim("");
    setPhase("idle");
    if (msg && !cancelled) showError(msg);
  };

  async function upload(blob: Blob, request: AbortController) {
    if (!isCurrent(request)) return;
    if (blob.size > (serverStatus()?.maxBytes ?? DEFAULT_MAX_BYTES))
      return resetToIdle(t("voice.errClipTooLarge"));
    setPhase("transcribing");
    try {
      const form = new FormData();
      form.append("file", blob, `dictation.${audioExtension(blob.type)}`);
      if (opts.contextHint()) form.append("prompt", opts.contextHint() as string);
      const res = await fetch("/api/voice/transcribe", {
        method: "POST",
        credentials: "same-origin",
        body: form,
        signal: request.signal,
      });
      const data = (await res.json().catch(() => null)) as {
        text?: string;
        error?: string;
        code?: string;
      } | null;
      if (!isCurrent(request)) return;
      if (!res.ok)
        return showError(
          translateErrorCode(data?.code, data?.error || t("voice.errCouldNotTranscribe")),
        );
      const text = data?.text?.trim() ?? "";
      if (text) opts.onTranscript(text);
      else showError(t("voice.errNoSpeech"));
    } catch {
      if (isCurrent(request)) showError(t("voice.errServiceUnreachable"));
    } finally {
      if (isCurrent(request)) {
        session = undefined;
        setPhase("idle");
      }
    }
  }

  function startBrowserSpeech() {
    const Ctor = resolveSpeechRec();
    if (!Ctor) return resetToIdle();
    [cancelled, finalBuf] = [false, ""];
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
      if (cancelled || disposed || recognition !== rec) return;
      let interim = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const r = ev.results[i];
        const piece = r?.[0]?.transcript ?? "";
        if (!piece) continue;
        if (r?.isFinal) finalBuf = finalBuf ? `${finalBuf} ${piece.trim()}` : piece.trim();
        else interim += piece;
      }
      emitInterim([finalBuf, interim.trim()].filter(Boolean).join(" "));
    };
    const end = (code?: string) => {
      if (disposed || recognition !== rec) return;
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
    if (disposed || !session) return;
    if (!recorder && !recognition) return cancel();
    cancelled = false;
    if (recorder && recorder.state !== "inactive") recorder.stop();
    else recognition?.stop();
  }

  function teardown() {
    cancelled = true;
    session?.abort();
    session = undefined;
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
    if (disposed || !session) return;
    [cancelled, finalBuf] = [true, ""];
    teardown();
    setPhase("idle");
  }

  function start() {
    if (disposed || session || opts.disabled() || phase() !== "idle" || !supported()) return;
    const request = new AbortController();
    session = request;
    if (!useServerSTT()) return startBrowserSpeech();
    [cancelled, chunks] = [false, []];
    setNotice("");
    setPhase("starting");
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
        if (!isCurrent(request)) {
          for (const tr of s.getTracks()) tr.stop();
          return;
        }
        stream = s;
        const mimeType =
          typeof MediaRecorder !== "undefined" &&
          typeof MediaRecorder.isTypeSupported === "function"
            ? (PREFERRED_MIME.find((c) => MediaRecorder.isTypeSupported(c)) ?? "")
            : "audio/webm";
        const rec = new MediaRecorder(s, {
          audioBitsPerSecond: 24_000,
          ...(mimeType ? { mimeType } : {}),
        });
        recorder = rec;
        rec.ondataavailable = (e) => {
          if (!isCurrent(request)) return;
          if (e.data.size > 0) chunks.push(e.data);
        };
        rec.onstop = () => {
          if (!isCurrent(request)) return;
          stopAudio();
          const recorded = chunks;
          chunks = [];
          recorder = undefined;
          if (cancelled || !recorded.length) return resetToIdle();
          void upload(
            new Blob(recorded, { type: rec.mimeType || mimeType || "audio/webm" }),
            request,
          );
        };
        maxTimer = setTimeout(finish, (serverStatus()?.maxSeconds ?? DEFAULT_MAX_SECONDS) * 1000);
        setPhase("recording");
        rec.start(250);
      })
      .catch((cause) => {
        if (!isCurrent(request)) return;
        resetToIdle(
          t(
            (MIC_ERR[cause instanceof Error ? cause.name : ""] ??
              "voice.errMicAccess") as "voice.errMicAccess",
          ),
        );
      });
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
    void fetchVoiceServerStatus().then((status) => active && setServerStatus(status));
    return () => {
      active = false;
      disposed = true;
      clearTimeout(noticeTimer);
      teardown();
    };
  });

  return {
    phase,
    localInterim,
    notice,
    supported,
    triggerTitle: () => t(useServerSTT() ? "voice.titleCluster" : "voice.titleBrowser"),
    start,
    finish,
    cancel,
    toggle: () => {
      if (phase() === "idle") start();
      else if (phase() === "starting") cancel();
      else if (phase() === "recording") finish();
    },
  };
}
