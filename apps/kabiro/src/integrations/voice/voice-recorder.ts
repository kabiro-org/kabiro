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
  maxBytes: number;
  maxSeconds: number;
};

type AudioSession = {
  readonly analyser?: AnalyserNode;
  readonly sampleRate: number;
  stop(): void;
};

export type VoicePhase = "idle" | "starting" | "recording" | "transcribing";
export type VoiceFinishAction = "insert" | "send";

const LEVEL_HISTORY = 160;
const TARGET_SAMPLE_RATE = 16_000;
const [DEFAULT_MAX_SECONDS, DEFAULT_MAX_BYTES] = [180, 10 * 1024 * 1024];
const [MIN_CHUNK_SPEECH_MS, PAUSE_FLUSH_MS] = [1_200, 700];
const IDLE_LEVELS: readonly number[] = Array.from({ length: LEVEL_HISTORY }, () => 0);
const OFFLINE: VoiceServerStatus = {
  available: false,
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
// Buffer 2048 samples (~42ms @ 48kHz) inside the worklet and transfer zero-copy (~23 msg/s vs 375/s).
const WORKLET_SRC =
  'class P extends AudioWorkletProcessor{constructor(){super();this.b=new Float32Array(2048);this.o=0}process(i){const c=i[0]?.[0];if(!c)return true;let s=0;while(s<c.length){const n=Math.min(this.b.length-this.o,c.length-s);this.b.set(c.subarray(s,s+n),this.o);this.o+=n;s+=n;if(this.o===this.b.length){const u=this.b;this.b=new Float32Array(2048);this.o=0;this.port.postMessage(u,[u.buffer])}}return true}}registerProcessor("kabiro-pcm",P);';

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

const resolveAudioContext = (): (new () => AudioContext) | undefined => {
  if (typeof window === "undefined") return undefined;
  const w = window as unknown as {
    AudioContext?: new () => AudioContext;
    webkitAudioContext?: new () => AudioContext;
  };
  return w.AudioContext ?? w.webkitAudioContext;
};

function frameRms(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i] ?? 0;
    sum += v * v;
  }
  return samples.length > 0 ? Math.sqrt(sum / samples.length) : 0;
}

export function encodeWav16k(chunks: readonly Float32Array[], sourceRate: number): Blob {
  let totalIn = 0;
  for (const c of chunks) totalIn += c.length;
  const rate = sourceRate > 0 ? sourceRate : TARGET_SAMPLE_RATE;
  const ratio = rate / TARGET_SAMPLE_RATE;
  const totalOut = Math.max(1, Math.round(totalIn / ratio));
  const merged = new Float32Array(totalIn);
  let pos = 0;
  for (const c of chunks) {
    merged.set(c, pos);
    pos += c.length;
  }
  const buffer = new ArrayBuffer(44 + totalOut * 2);
  const view = new DataView(buffer);
  const writeStr = (off: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + totalOut * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, TARGET_SAMPLE_RATE, true);
  view.setUint32(28, TARGET_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, totalOut * 2, true);

  let outOff = 44;
  for (let i = 0; i < totalOut; i++) {
    let sample = 0;
    if (ratio >= 1) {
      const start = Math.floor(i * ratio);
      const end = Math.min(totalIn, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let acc = 0;
      for (let j = start; j < end; j++) acc += merged[j] ?? 0;
      sample = acc / (end - start);
    } else {
      const idx = i * ratio;
      const lo = Math.min(totalIn - 1, Math.floor(idx));
      const hi = Math.min(totalIn - 1, lo + 1);
      const frac = idx - lo;
      sample = (merged[lo] ?? 0) * (1 - frac) + (merged[hi] ?? 0) * frac;
    }
    const clamped = Math.max(-1, Math.min(1, sample));
    view.setInt16(outOff, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    outOff += 2;
  }
  return new Blob([buffer], { type: "audio/wav" });
}

async function createCaptureNode(
  ctx: AudioContext,
  onFrame: (frame: Float32Array) => void,
): Promise<AudioNode> {
  if (
    ctx.audioWorklet &&
    typeof AudioWorkletNode !== "undefined" &&
    typeof URL.createObjectURL === "function"
  ) {
    const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: "text/javascript" }));
    try {
      await ctx.audioWorklet.addModule(url);
      const worklet = new AudioWorkletNode(ctx, "kabiro-pcm");
      worklet.port.onmessage = (ev: MessageEvent<Float32Array>) => {
        if (ev.data instanceof Float32Array && ev.data.length > 0) onFrame(ev.data);
      };
      return worklet;
    } catch {
      // Fall through to ScriptProcessorNode when AudioWorklet is unavailable
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  if (typeof ctx.createScriptProcessor === "function") {
    const proc = ctx.createScriptProcessor(4096, 1, 1);
    proc.onaudioprocess = (ev) => {
      const ch = ev.inputBuffer.getChannelData(0);
      if (ch.length > 0) onFrame(ch.slice());
    };
    return proc;
  }
  throw new Error("No audio capture processor available");
}

function hasAudibleTail(
  frames: readonly Float32Array[],
  samples: number,
  rate: number,
  hasCommitted: boolean,
): boolean {
  if (!frames.length || samples <= 0) return false;
  if (!hasCommitted) return true;
  return samples >= rate * 0.15 && frames.some((f) => frameRms(f) > 0.001);
}

function isUnrelatedInteractiveTarget(target: EventTarget | null, scope?: HTMLElement): boolean {
  if (!(target instanceof Element)) return false;
  if (scope?.contains(target)) return false;
  return Boolean(
    target.closest(
      'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"], [role="dialog"], [role="menu"], :popover-open',
    ),
  );
}

function resolveVoiceKeyAction(
  e: KeyboardEvent,
  phase: VoicePhase,
  enterToFinish: boolean,
  canDirectSend: boolean,
): "cancel" | VoiceFinishAction | undefined {
  if (e.key === "Escape") return "cancel";
  if (phase !== "recording" || e.key !== "Enter" || e.shiftKey || e.altKey) return undefined;
  const mod = e.metaKey || e.ctrlKey;
  if (mod && canDirectSend) return "send";
  if (!mod && enterToFinish) return "insert";
  return undefined;
}

export function formatVoiceDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds < 10 ? "0" : ""}${seconds}`;
}

export function useVoiceDictation(opts: {
  disabled: () => boolean | undefined;
  enterToFinish?: (() => boolean) | undefined;
  canDirectSend?: (() => boolean) | undefined;
  scopeEl?: (() => HTMLElement | undefined) | undefined;
  onTranscript: (text: string, action: VoiceFinishAction) => void;
  onInterim?: ((text: string) => void) | undefined;
  onStateChange?: ((active: boolean) => void) | undefined;
}) {
  const [serverStatus, setServerStatus] = createSignal<VoiceServerStatus>();
  const [caps, setCaps] = createSignal({ speech: false, recorder: false });
  const [phase, setPhaseRaw] = createSignal<VoicePhase>("idle");
  const [localInterim, setLocalInterim] = createSignal("");
  const [notice, setNotice] = createSignal("");
  const [levels, setLevels] = createSignal<readonly number[]>(IDLE_LEVELS);
  const [elapsedMs, setElapsedMs] = createSignal(0);

  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let maxTimer: ReturnType<typeof setTimeout> | undefined;
  let rafID: number | undefined;
  let activeAudio: AudioSession | undefined;
  let recognition: SpeechRec | undefined;

  let chunkFrames: Float32Array[] = [];
  let chunkSamples = 0;
  let sampleRate = TARGET_SAMPLE_RATE;
  let speechMs = 0;
  let silenceMs = 0;
  let noiseFloor = 0.008;
  let peakLevel = 0.06;
  let latestRms = 0;
  let committed: string[] = [];
  let chunkPending: Promise<void> | undefined;
  let chunkError = "";

  let cancelled = false;
  let finalBuf = "";
  let speechAction: VoiceFinishAction = "insert";
  let stopKeys: (() => void) | undefined;
  let session: AbortController | undefined;
  let disposed = false;

  const isCurrent = (request: AbortController) =>
    !disposed && !request.signal.aborted && session === request;

  const useServerSTT = () => Boolean(serverStatus()?.available && caps().recorder);
  const supported = () => useServerSTT() || caps().speech;
  const maxSeconds = () => serverStatus()?.maxSeconds ?? DEFAULT_MAX_SECONDS;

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

  const stopMeter = () => {
    if (rafID !== undefined && typeof cancelAnimationFrame === "function")
      cancelAnimationFrame(rafID);
    rafID = undefined;
  };

  const stopAudio = () => {
    stopMeter();
    clearTimeout(maxTimer);
    maxTimer = undefined;
    const handle = activeAudio;
    activeAudio = undefined;
    handle?.stop();
  };

  const setPhase = (next: VoicePhase) => {
    if (disposed) return;
    stopKeys?.();
    if (next !== "idle" && typeof window !== "undefined") {
      const onKey = (e: KeyboardEvent) => {
        if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
        if (isUnrelatedInteractiveTarget(e.target, opts.scopeEl?.())) return;
        const action = resolveVoiceKeyAction(
          e,
          next,
          Boolean(opts.enterToFinish?.()),
          Boolean(opts.canDirectSend?.()),
        );
        if (!action) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (action === "cancel") cancel();
        else finish(action);
      };
      window.addEventListener("keydown", onKey, true);
      stopKeys = () => {
        window.removeEventListener("keydown", onKey, true);
        stopKeys = undefined;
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

  const resetBuffers = () => {
    chunkFrames = [];
    chunkSamples = 0;
    speechMs = 0;
    silenceMs = 0;
    noiseFloor = 0.008;
    peakLevel = 0.06;
    latestRms = 0;
    committed = [];
    chunkPending = undefined;
    chunkError = "";
    speechAction = "insert";
    setLevels(IDLE_LEVELS);
    setElapsedMs(0);
  };

  const resetToIdle = (msg?: string) => {
    session = undefined;
    stopAudio();
    resetBuffers();
    emitInterim("");
    setPhase("idle");
    if (msg && !cancelled) showError(msg);
  };

  async function transcribeWav(wav: Blob, request: AbortController): Promise<string | undefined> {
    if (!isCurrent(request)) return undefined;
    if (wav.size > (serverStatus()?.maxBytes ?? DEFAULT_MAX_BYTES)) {
      chunkError = t("voice.errClipTooLarge");
      return undefined;
    }
    try {
      const res = await fetch("/api/voice/transcribe", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "audio/wav" },
        body: wav,
        signal: request.signal,
      });
      const data = (await res.json().catch(() => null)) as {
        text?: string;
        error?: string;
        code?: string;
      } | null;
      if (!isCurrent(request)) return undefined;
      if (!res.ok) {
        chunkError = translateErrorCode(
          data?.code,
          data?.error || t("voice.errCouldNotTranscribe"),
        );
        return undefined;
      }
      return data?.text?.trim() ?? "";
    } catch {
      if (isCurrent(request)) chunkError = t("voice.errServiceUnreachable");
      return undefined;
    }
  }

  function flushChunkInBackground(request: AbortController) {
    const frames = chunkFrames;
    const samples = chunkSamples;
    chunkFrames = [];
    chunkSamples = 0;
    speechMs = 0;
    silenceMs = 0;
    if (!frames.length) return;
    const wav = encodeWav16k(frames, sampleRate);
    const task = transcribeWav(wav, request)
      .then((text) => {
        if (!isCurrent(request)) return;
        if (text === undefined) {
          chunkFrames = [...frames, ...chunkFrames];
          chunkSamples += samples;
          return;
        }
        chunkError = "";
        if (!text) return;
        committed.push(text);
        emitInterim(committed.join(" "));
      })
      .finally(() => {
        if (chunkPending === task) chunkPending = undefined;
      });
    chunkPending = task;
  }

  function onPcmFrame(frame: Float32Array, request: AbortController) {
    if (!isCurrent(request) || phase() !== "recording") return;
    chunkFrames.push(frame);
    chunkSamples += frame.length;
    const rms = frameRms(frame);
    latestRms = rms;
    if (speechMs === 0 && rms < 0.035)
      noiseFloor = Math.min(0.035, Math.max(0.003, noiseFloor * 0.78 + rms * 0.22));
    else if (rms < noiseFloor * 1.8) noiseFloor = Math.max(0.003, noiseFloor * 0.92 + rms * 0.08);
    else noiseFloor = Math.min(0.04, noiseFloor * 0.996 + rms * 0.004);
    const speechThreshold = Math.max(0.012, noiseFloor * 2.6);
    const silenceThreshold = Math.max(0.008, noiseFloor * 1.6);
    const frameMs = (frame.length / sampleRate) * 1000;
    if (rms >= speechThreshold) {
      speechMs += frameMs;
      silenceMs = 0;
    } else if (rms < silenceThreshold && speechMs > 0) {
      silenceMs += frameMs;
    }
    if (speechMs >= MIN_CHUNK_SPEECH_MS && silenceMs >= PAUSE_FLUSH_MS && !chunkPending)
      flushChunkInBackground(request);
  }

  function startMeterLoop(request: AbortController) {
    if (typeof requestAnimationFrame !== "function") return;
    const startedAt = performance.now();
    let lastSampleAt = startedAt;
    const node = activeAudio?.analyser;
    const timeBuf = node ? new Uint8Array(node.fftSize) : undefined;
    const tick = (now: number) => {
      if (!isCurrent(request) || phase() !== "recording") return;
      setElapsedMs(Math.max(0, now - startedAt));
      if (now - lastSampleAt >= 50) {
        lastSampleAt = now;
        let level = latestRms;
        if (node && timeBuf) {
          node.getByteTimeDomainData(timeBuf);
          let sum = 0;
          for (let i = 0; i < timeBuf.length; i++) {
            const v = ((timeBuf[i] ?? 128) - 128) / 128;
            sum += v * v;
          }
          level = Math.max(level, Math.sqrt(sum / timeBuf.length));
        }
        peakLevel = Math.max(level, peakLevel * 0.985, 0.05);
        const normalized = Math.min(
          1,
          Math.max(0, (level - noiseFloor * 0.7) / (peakLevel * 1.05)),
        );
        setLevels((prev) => [...prev.slice(1), normalized]);
      }
      rafID = requestAnimationFrame(tick);
    };
    rafID = requestAnimationFrame(tick);
  }

  function startBrowserSpeech(request: AbortController) {
    const Ctor = resolveSpeechRec();
    if (!Ctor) return resetToIdle();
    [cancelled, finalBuf] = [false, ""];
    setNotice("");
    emitInterim("");
    resetBuffers();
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
      const committedText = finalBuf.trim();
      const action = speechAction;
      finalBuf = "";
      resetToIdle(
        code !== undefined
          ? t(
              (SPEECH_ERR[code] ??
                "voice.errStoppedUnexpectedly") as "voice.errStoppedUnexpectedly",
            )
          : undefined,
      );
      if (!cancelled && code === undefined && committedText)
        opts.onTranscript(committedText, action);
    };
    rec.onerror = (e) => end(e?.error ?? "");
    rec.onend = () => end();
    recognition = rec;
    setPhase("recording");
    startMeterLoop(request);
    try {
      rec.start();
    } catch {
      recognition = undefined;
      resetToIdle(t("voice.errCouldNotStart"));
    }
  }

  async function finalizeServerRecording(request: AbortController, action: VoiceFinishAction) {
    stopAudio();
    setPhase("transcribing");
    try {
      if (chunkPending) await chunkPending;
      if (!isCurrent(request)) return;
      const tailFrames = chunkFrames;
      const tailSamples = chunkSamples;
      chunkFrames = [];
      chunkSamples = 0;
      let tailText = "";
      if (hasAudibleTail(tailFrames, tailSamples, sampleRate, committed.length > 0)) {
        const result = await transcribeWav(encodeWav16k(tailFrames, sampleRate), request);
        if (result !== undefined) {
          chunkError = "";
          tailText = result;
        }
      }
      if (!isCurrent(request)) return;
      const text = [...committed, tailText].filter(Boolean).join(" ").trim();
      const err = chunkError;
      session = undefined;
      resetBuffers();
      emitInterim("");
      setPhase("idle");
      if (text) opts.onTranscript(text, action);
      if (err) showError(err);
      else if (!text) showError(t("voice.errNoSpeech"));
    } catch {
      if (isCurrent(request)) resetToIdle(t("voice.errServiceUnreachable"));
    }
  }

  function finish(action: VoiceFinishAction = "insert") {
    if (disposed || !session) return;
    if (recognition) {
      cancelled = false;
      speechAction = action;
      recognition.stop();
      return;
    }
    if (phase() !== "recording") return cancel();
    cancelled = false;
    void finalizeServerRecording(session, action);
  }

  function teardown() {
    cancelled = true;
    session?.abort();
    session = undefined;
    stopKeys?.();
    emitInterim("");
    stopAudio();
    resetBuffers();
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

  async function openPcmCapture(s: MediaStream, request: AbortController): Promise<AudioSession> {
    const AudioCtx = resolveAudioContext();
    if (!AudioCtx) throw new Error("AudioContext unavailable");
    const ctx = new AudioCtx();
    const nodes: AudioNode[] = [];
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      for (const n of nodes) {
        try {
          n.disconnect();
        } catch {}
      }
      void ctx.close().catch(() => {});
      for (const tr of s.getTracks()) tr.stop();
    };
    try {
      const source = ctx.createMediaStreamSource(s);
      const gain = ctx.createGain();
      gain.gain.value = 0;
      nodes.push(source, gain);
      let nodeAnalyser: AnalyserNode | undefined;
      if (typeof ctx.createAnalyser === "function") {
        nodeAnalyser = ctx.createAnalyser();
        nodeAnalyser.fftSize = 256;
        nodeAnalyser.smoothingTimeConstant = 0.7;
        source.connect(nodeAnalyser);
      }
      const capture = await createCaptureNode(ctx, (frame) => onPcmFrame(frame, request));
      nodes.push(capture);
      if (!isCurrent(request)) {
        cleanup();
        throw new Error("aborted");
      }
      source.connect(capture);
      capture.connect(gain);
      gain.connect(ctx.destination);
      if (ctx.state === "suspended" && typeof ctx.resume === "function") await ctx.resume();
      if (!isCurrent(request)) {
        cleanup();
        throw new Error("aborted");
      }
      return {
        ...(nodeAnalyser ? { analyser: nodeAnalyser } : {}),
        sampleRate: ctx.sampleRate || TARGET_SAMPLE_RATE,
        stop: cleanup,
      };
    } catch (cause) {
      cleanup();
      throw cause;
    }
  }

  function start() {
    if (disposed || session || opts.disabled() || phase() !== "idle" || !supported()) return;
    const request = new AbortController();
    session = request;
    if (!useServerSTT()) return startBrowserSpeech(request);
    cancelled = false;
    resetBuffers();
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
      .then(async (s) => {
        if (!isCurrent(request)) {
          for (const tr of s.getTracks()) tr.stop();
          return;
        }
        const handle = await openPcmCapture(s, request);
        if (!isCurrent(request)) {
          handle.stop();
          return;
        }
        activeAudio = handle;
        sampleRate = handle.sampleRate;
        maxTimer = setTimeout(() => finish("insert"), maxSeconds() * 1000);
        setPhase("recording");
        startMeterLoop(request);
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
        Boolean(resolveAudioContext()) &&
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
    levels,
    elapsedMs,
    maxSeconds,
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
      else if (phase() === "recording") finish("insert");
    },
  };
}
