/**
 * Browser-independent, W3C Web Audio full-duplex audio engine:
 * - Single AudioContext created & unlocked synchronously in the user gesture
 * - MediaStreamAudioDestinationNode -> <audio autoplay playsinline> output routing
 *   (automatically follows OS/Bluetooth A2DP<->HFP route switches + native hardware AEC)
 * - Off-main-thread AudioWorklet capture with ScriptProcessor fallback if CSP blocks blob:
 * - Per-turn isolated GainNode playback with 80ms initial pre-buffer + contiguous scheduling
 */

export type DuplexAudioCallbacks = {
  onMicPcmBase64: (base64Pcm16k: string, rmsLevel: number) => void;
  onPlaybackIdle: () => void;
  onAudioBlocked?: (blocked: boolean) => void;
  onTrackEnded?: () => void;
};

export type DuplexAudioEngine = {
  readonly contextState: AudioContextState | "unavailable";
  attachMicrophone: (stream: MediaStream) => Promise<void>;
  enqueuePcm24k: (base64: string) => void;
  interrupt: () => void;
  playReadyChime: () => void;
  getPlaybackLevel: () => number;
  resume: () => Promise<boolean>;
  destroy: () => void;
};

type AudioContextCtor = typeof AudioContext;

function getAudioContextCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") return null;
  const win = window as unknown as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

/**
 * Boxcar low-pass averaged downsampler from arbitrary device sample rate
 * (e.g. 48 / 44.1 kHz) to signed 16-bit PCM @ 16 kHz.
 */
export function downsampleTo16kInt16(input: Float32Array, sampleRate: number): Int16Array {
  const ratio = Math.max(1, sampleRate / 16_000);
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
    let acc = 0;
    for (let j = start; j < end; j += 1) acc += input[j] ?? 0;
    const sample = Math.max(-1, Math.min(1, acc / (end - start)));
    out[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return out;
}

export function int16ToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += 0x2000) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 0x2000)));
  }
  return btoa(chunks.join(""));
}

export function pcm24kBase64ToFloat32(base64: string): Float32Array {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  const samples = new Float32Array(Math.floor(bytes.length / 2));
  for (let i = 0; i < samples.length; i += 1) {
    samples[i] = view.getInt16(i * 2, true) / 0x8000;
  }
  return samples;
}

const CAPTURE_WORKLET_SOURCE = `
class KabiroPcm16kCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._acc = [];
    this._accLen = 0;
    this._targetInput = Math.max(256, Math.round(sampleRate * 0.032));
  }
  process(inputs) {
    const chan = inputs[0] && inputs[0][0];
    if (!chan || !chan.length) return true;
    this._acc.push(new Float32Array(chan));
    this._accLen += chan.length;
    if (this._accLen >= this._targetInput) {
      const merged = new Float32Array(this._accLen);
      let off = 0;
      for (const part of this._acc) {
        merged.set(part, off);
        off += part.length;
      }
      this._acc = [];
      this._accLen = 0;

      const ratio = Math.max(1, sampleRate / 16000);
      const outLen = Math.max(1, Math.floor(merged.length / ratio));
      const pcm = new Int16Array(outLen);
      let sumSq = 0;
      for (let i = 0; i < outLen; i++) {
        const s = Math.floor(i * ratio);
        const e = Math.min(merged.length, Math.max(s + 1, Math.floor((i + 1) * ratio)));
        let sum = 0;
        for (let j = s; j < e; j++) sum += merged[j];
        const v = Math.max(-1, Math.min(1, sum / (e - s)));
        sumSq += v * v;
        pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
      }
      const rms = Math.min(1, Math.sqrt(sumSq / outLen) * 5.2);
      this.port.postMessage({ pcm: pcm.buffer, rms }, [pcm.buffer]);
    }
    return true;
  }
}
registerProcessor("kabiro-pcm16k-capture", KabiroPcm16kCaptureProcessor);
`;

type TurnPlayback = {
  gain: GainNode;
  sources: Set<AudioBufferSourceNode>;
  started: boolean;
  interrupted: boolean;
};

export function createDuplexAudioEngine(callbacks: DuplexAudioCallbacks): DuplexAudioEngine {
  const AudioCtx = getAudioContextCtor();
  const ctx = AudioCtx ? new AudioCtx({ latencyHint: "interactive" }) : undefined;

  let destroyed = false;
  let micStream: MediaStream | undefined;
  let micSource: MediaStreamAudioSourceNode | undefined;
  let workletNode: AudioWorkletNode | undefined;
  let fallbackProc: ScriptProcessorNode | undefined;
  let fallbackMute: GainNode | undefined;

  let analyser: AnalyserNode | undefined;
  let analyserData: Uint8Array<ArrayBuffer> | undefined;
  let currentTurn: TurnPlayback | undefined;
  let nextPlayAt = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  if (ctx) {
    analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyserData = new Uint8Array(new ArrayBuffer(analyser.fftSize));
    analyser.connect(ctx.destination);

    if (ctx.state !== "running") void ctx.resume().catch(() => {});

    ctx.onstatechange = () => {
      if (destroyed) return;
      if (ctx.state === "running") {
        callbacks.onAudioBlocked?.(false);
      } else if (ctx.state === "suspended" || (ctx.state as string) === "interrupted") {
        void ctx
          .resume()
          .then(() => {
            if (!destroyed) callbacks.onAudioBlocked?.(ctx.state !== "running");
          })
          .catch(() => {
            if (!destroyed) callbacks.onAudioBlocked?.(true);
          });
      }
    };
  }

  function ensureTurn(): TurnPlayback | undefined {
    if (!ctx || !analyser || destroyed) return undefined;
    if (!currentTurn || currentTurn.interrupted) {
      const gain = ctx.createGain();
      gain.gain.value = 1;
      gain.connect(analyser);
      currentTurn = { gain, sources: new Set(), started: false, interrupted: false };
    }
    return currentTurn;
  }

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  }

  async function resume(): Promise<boolean> {
    if (!ctx || destroyed) return false;
    try {
      if (ctx.state !== "running") await ctx.resume();
      const running = ctx.state === "running";
      callbacks.onAudioBlocked?.(!running);
      return running;
    } catch {
      callbacks.onAudioBlocked?.(true);
      return false;
    }
  }

  async function attachMicrophone(stream: MediaStream): Promise<void> {
    if (destroyed || !ctx) {
      for (const tr of stream.getTracks()) tr.stop();
      return;
    }
    micStream = stream;
    for (const tr of stream.getAudioTracks()) {
      tr.onended = () => {
        if (!destroyed) callbacks.onTrackEnded?.();
      };
    }

    await resume();
    if (destroyed) return;

    micSource = ctx.createMediaStreamSource(stream);

    if (typeof AudioWorkletNode !== "undefined" && ctx.audioWorklet) {
      const blob = new Blob([CAPTURE_WORKLET_SOURCE], { type: "application/javascript" });
      const moduleUrl = URL.createObjectURL(blob);
      try {
        await ctx.audioWorklet.addModule(moduleUrl);
        URL.revokeObjectURL(moduleUrl);
        if (destroyed) return;
        workletNode = new AudioWorkletNode(ctx, "kabiro-pcm16k-capture", {
          numberOfInputs: 1,
          numberOfOutputs: 0,
          channelCount: 1,
        });
        workletNode.port.onmessage = (ev: MessageEvent<{ pcm: ArrayBuffer; rms: number }>) => {
          if (destroyed) return;
          const pcm = new Int16Array(ev.data.pcm);
          callbacks.onMicPcmBase64(int16ToBase64(pcm), ev.data.rms);
        };
        micSource.connect(workletNode);
        return;
      } catch {
        URL.revokeObjectURL(moduleUrl);
        if (destroyed) return;
      }
    }

    const bufSize = ctx.sampleRate <= 24_000 ? 1024 : 2048;
    fallbackProc = ctx.createScriptProcessor(bufSize, 1, 1);
    fallbackMute = ctx.createGain();
    fallbackMute.gain.value = 0;
    fallbackProc.onaudioprocess = (ev) => {
      if (destroyed) return;
      const chan = ev.inputBuffer.getChannelData(0);
      const pcm = downsampleTo16kInt16(chan, ctx.sampleRate);
      let sumSq = 0;
      for (let i = 0; i < chan.length; i += 8) sumSq += (chan[i] ?? 0) * (chan[i] ?? 0);
      const rms = Math.min(1, Math.sqrt(sumSq / Math.max(1, chan.length / 8)) * 5.2);
      callbacks.onMicPcmBase64(int16ToBase64(pcm), rms);
    };
    micSource.connect(fallbackProc);
    fallbackProc.connect(fallbackMute);
    fallbackMute.connect(ctx.destination);
  }

  function interrupt(): void {
    clearIdleTimer();
    if (!ctx) return;
    const oldTurn = currentTurn;
    currentTurn = undefined;
    nextPlayAt = ctx.currentTime;
    if (!oldTurn) return;
    oldTurn.interrupted = true;
    try {
      const now = ctx.currentTime;
      oldTurn.gain.gain.cancelScheduledValues(now);
      oldTurn.gain.gain.setValueAtTime(oldTurn.gain.gain.value, now);
      oldTurn.gain.gain.linearRampToValueAtTime(0, now + 0.012);
    } catch {
      /* ignore */
    }
    const stopAt = ctx.currentTime + 0.014;
    for (const src of oldTurn.sources) {
      try {
        src.stop(stopAt);
      } catch {
        try {
          src.stop();
        } catch {
          /* ignore */
        }
      }
    }
    oldTurn.sources.clear();
    setTimeout(() => {
      try {
        oldTurn.gain.disconnect();
      } catch {
        /* ignore */
      }
    }, 30);
  }

  function enqueuePcm24k(base64: string): void {
    if (!ctx || destroyed) return;
    if (ctx.state !== "running") void resume();
    clearIdleTimer();

    const samples = pcm24kBase64ToFloat32(base64);
    if (!samples.length) return;
    const turn = ensureTurn();
    if (!turn) return;

    const buffer = ctx.createBuffer(1, samples.length, 24_000);
    buffer.getChannelData(0).set(samples);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(turn.gain);

    const now = ctx.currentTime;
    if (!turn.started) {
      turn.started = true;
      nextPlayAt = Math.max(now + 0.08, nextPlayAt);
    } else if (nextPlayAt < now) {
      nextPlayAt = now + 0.025;
    }
    src.start(nextPlayAt);
    nextPlayAt += buffer.duration;
    turn.sources.add(src);

    src.onended = () => {
      turn.sources.delete(src);
      src.disconnect();
      if (!destroyed && currentTurn === turn && turn.sources.size === 0) {
        clearIdleTimer();
        idleTimer = setTimeout(() => {
          if (!destroyed && currentTurn === turn && turn.sources.size === 0) {
            callbacks.onPlaybackIdle();
          }
        }, 220);
      }
    };
  }

  function playReadyChime(): void {
    if (!ctx || !analyser || destroyed) return;
    try {
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(520, now);
      osc.frequency.exponentialRampToValueAtTime(680, now + 0.11);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(0.16, now + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);
      osc.connect(gain);
      gain.connect(analyser);
      osc.start(now);
      osc.stop(now + 0.17);
      osc.onended = () => {
        osc.disconnect();
        gain.disconnect();
      };
    } catch {
      /* ignore */
    }
  }

  function getPlaybackLevel(): number {
    if (!analyser || !analyserData || !currentTurn || currentTurn.sources.size === 0) return 0;
    analyser.getByteTimeDomainData(analyserData);
    let sumSq = 0;
    for (let i = 0; i < analyserData.length; i += 2) {
      const v = ((analyserData[i] ?? 128) - 128) / 128;
      sumSq += v * v;
    }
    return Math.min(1, Math.sqrt(sumSq / (analyserData.length / 2)) * 3.8);
  }

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    clearIdleTimer();
    interrupt();
    try {
      if (workletNode) {
        workletNode.port.onmessage = null;
        workletNode.disconnect();
      }
      if (fallbackProc) {
        fallbackProc.onaudioprocess = null;
        fallbackProc.disconnect();
      }
      fallbackMute?.disconnect();
      micSource?.disconnect();
      analyser?.disconnect();
    } catch {
      /* ignore */
    }
    for (const tr of micStream?.getTracks() ?? []) tr.stop();
    if (ctx) {
      ctx.onstatechange = null;
      void ctx.close().catch(() => {});
    }
  }

  return {
    get contextState() {
      return ctx ? ctx.state : "unavailable";
    },
    attachMicrophone,
    enqueuePcm24k,
    interrupt,
    playReadyChime,
    getPlaybackLevel,
    resume,
    destroy,
  };
}
