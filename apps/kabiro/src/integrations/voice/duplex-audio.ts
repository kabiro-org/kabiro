/**
 * Browser-independent, W3C Web Audio full-duplex audio engine:
 * - Single AudioContext created & unlocked synchronously in the user gesture
 * - Off-main-thread shared AudioWorklet capture with ScriptProcessor fallback if CSP blocks blob:
 * - Per-turn isolated GainNode playback with 80ms initial pre-buffer + contiguous scheduling
 */
import { attachPcmWorkletCapture, type PcmStreamCaptureHandle } from "./voice-audio-worklet";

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

function tryIgnore(fn: () => void): void {
  try {
    fn();
  } catch {
    // Web Audio teardown/interruption calls may throw if already stopped or disconnected.
  }
}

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
  let workletHandle: PcmStreamCaptureHandle | undefined;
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
        void resume();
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
    if (!idleTimer) return;
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }

  async function resume(): Promise<boolean> {
    if (!ctx || destroyed) return false;
    try {
      if (ctx.state !== "running") await ctx.resume();
      const running = ctx.state === "running";
      if (!destroyed) callbacks.onAudioBlocked?.(!running);
      return running;
    } catch {
      if (!destroyed) callbacks.onAudioBlocked?.(true);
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

    if (typeof AudioWorkletNode !== "undefined" && ctx.audioWorklet) {
      try {
        const handle = await attachPcmWorkletCapture(ctx, stream, {
          targetRate: 16_000,
          chunkMs: 32,
          bands: 1,
          rmsGain: 5.2,
          rmsFloor: 0,
          connectSilentOutput: false,
          onChunk: (pcm, levels) => {
            if (!destroyed) {
              callbacks.onMicPcmBase64(int16ToBase64(new Int16Array(pcm)), levels[0] ?? 0);
            }
          },
        });
        if (destroyed) {
          handle.stop();
          return;
        }
        workletHandle = handle;
        return;
      } catch {
        // Fall back to ScriptProcessorNode when CSP blocks blob: worklet modules.
        if (destroyed) return;
      }
    }

    micSource = ctx.createMediaStreamSource(stream);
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
    tryIgnore(() => {
      const now = ctx.currentTime;
      oldTurn.gain.gain.cancelScheduledValues(now);
      oldTurn.gain.gain.setValueAtTime(oldTurn.gain.gain.value, now);
      oldTurn.gain.gain.linearRampToValueAtTime(0, now + 0.012);
    });
    const stopAt = ctx.currentTime + 0.014;
    for (const src of oldTurn.sources) {
      try {
        src.stop(stopAt);
      } catch {
        tryIgnore(() => src.stop());
      }
    }
    oldTurn.sources.clear();
    setTimeout(() => tryIgnore(() => oldTurn.gain.disconnect()), 30);
  }

  function enqueuePcm24k(base64: string): void {
    if (!ctx || destroyed) return;
    if (ctx.state !== "running") void resume();
    clearIdleTimer();

    const samples = pcm24kBase64ToFloat32(base64);
    const turn = samples.length ? ensureTurn() : undefined;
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
    const out = analyser;
    tryIgnore(() => {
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
      gain.connect(out);
      osc.start(now);
      osc.stop(now + 0.17);
      osc.onended = () => {
        osc.disconnect();
        gain.disconnect();
      };
    });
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
    workletHandle?.stop();
    workletHandle = undefined;
    tryIgnore(() => {
      if (fallbackProc) {
        fallbackProc.onaudioprocess = null;
        fallbackProc.disconnect();
      }
      fallbackMute?.disconnect();
      micSource?.disconnect();
      analyser?.disconnect();
    });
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
