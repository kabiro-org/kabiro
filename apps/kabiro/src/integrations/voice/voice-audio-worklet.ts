const TARGET_PCM_SAMPLE_RATE = 24_000;

export type PcmWorkletCaptureOptions = {
  readonly targetRate?: number;
  readonly chunkMs?: number;
  readonly bands?: number;
  readonly rmsGain?: number;
  readonly rmsFloor?: number;
  readonly connectSilentOutput?: boolean;
  readonly onChunk: (pcm16: ArrayBuffer, levels: readonly number[]) => void;
};

export type PcmStreamCaptureHandle = { readonly stop: () => void };

const registeredProcessors = new WeakMap<AudioContext, Set<string>>();

export function tryIgnore(fn: () => void): void {
  try {
    fn();
  } catch {
    // Teardown/audio/socket calls may throw if already closed or disconnected.
  }
}

export const prefersReducedMotion = (): boolean =>
  typeof window !== "undefined" &&
  window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

function buildPcmWorkletSource(
  name: string,
  targetRate: number,
  chunkSamples: number,
  bands: number,
  rmsGain: number,
  rmsFloor: number,
): string {
  return `class KabiroPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._phase = 0; this._prev = 0; this._hasPrev = false; this._active = true;
    this._reset();
    this.port.onmessage = (e) => {
      if (e.data === "stop") { if (this._count > 0) this._emit(this._count); this._active = false; }
    };
  }
  _reset() {
    this._buf = new ArrayBuffer(${chunkSamples * 2});
    this._view = new DataView(this._buf);
    this._count = 0;
    this._sq = new Float64Array(${bands});
    this._n = new Uint32Array(${bands});
  }
  _emit(count) {
    const levels = new Array(${bands});
    for (let b = 0; b < ${bands}; b += 1) {
      const rms = this._n[b] > 0 ? Math.sqrt(this._sq[b] / this._n[b]) : 0;
      levels[b] = Math.max(${rmsFloor}, Math.min(1, ${rmsFloor} + rms * ${rmsGain}));
    }
    const out = count === ${chunkSamples} ? this._buf : this._buf.slice(0, count * 2);
    this.port.postMessage({ pcm16: out, levels }, [out]);
    this._reset();
  }
  process(inputs) {
    if (!this._active) return false;
    const ch = inputs[0] && inputs[0][0];
    if (!ch || ch.length === 0) return true;
    const ratio = sampleRate / ${targetRate};
    if (!(ratio > 0)) return true;
    const len = ch.length;
    while (this._phase < len) {
      const idx = Math.floor(this._phase);
      const frac = this._phase - idx;
      const s0 = idx === 0 ? (this._hasPrev ? this._prev : ch[0]) : ch[idx - 1];
      const s = Math.max(-1, Math.min(1, s0 + (ch[idx] - s0) * frac));
      const i16 = s < 0 ? Math.max(-32768, Math.round(s * 32768)) : Math.min(32767, Math.round(s * 32767));
      this._view.setInt16(this._count * 2, i16, true);
      const band = ${bands === 1 ? "0" : `Math.min(${bands - 1}, Math.floor((this._count * ${bands}) / ${chunkSamples}))`};
      this._sq[band] += s * s; this._n[band] += 1; this._count += 1;
      if (this._count >= ${chunkSamples}) this._emit(${chunkSamples});
      this._phase += ratio;
    }
    this._prev = ch[len - 1]; this._hasPrev = true; this._phase -= len;
    return true;
  }
}
registerProcessor(${JSON.stringify(name)}, KabiroPcmProcessor);`;
}

export const canStreamPcmAudio = (): boolean =>
  typeof window !== "undefined" &&
  typeof WebSocket !== "undefined" &&
  typeof AudioContext !== "undefined" &&
  typeof AudioWorkletNode !== "undefined" &&
  typeof Blob !== "undefined" &&
  typeof URL !== "undefined" &&
  typeof URL.createObjectURL === "function" &&
  Boolean(navigator.mediaDevices?.getUserMedia);

/**
 * Attaches a parameterized mono PCM16 LE AudioWorklet capture pipeline onto an
 * existing AudioContext without taking ownership of closing the context.
 */
export async function attachPcmWorkletCapture(
  ctx: AudioContext,
  stream: MediaStream,
  options: PcmWorkletCaptureOptions,
): Promise<PcmStreamCaptureHandle> {
  const targetRate = options.targetRate ?? TARGET_PCM_SAMPLE_RATE;
  const chunkSamples = Math.max(1, Math.round((targetRate * (options.chunkMs ?? 100)) / 1000));
  const bands = Math.max(1, options.bands ?? 4);
  const rmsGain = options.rmsGain ?? 4.5;
  const rmsFloor = options.rmsFloor ?? 0.2;
  const connectSilentOutput = options.connectSilentOutput ?? true;
  const name = `kabiro-pcm-${targetRate}-${chunkSamples}-${bands}-${Math.round(rmsGain * 10)}-${Math.round(rmsFloor * 100)}`;

  let source: MediaStreamAudioSourceNode | undefined;
  let node: AudioWorkletNode | undefined;
  let silentGain: GainNode | undefined;
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (node) {
      tryIgnore(() => node?.port.postMessage("stop"));
      node.port.onmessage = null;
      tryIgnore(() => node?.disconnect());
      node = undefined;
    }
    tryIgnore(() => source?.disconnect());
    tryIgnore(() => silentGain?.disconnect());
    source = undefined;
    silentGain = undefined;
  };

  try {
    let loaded = registeredProcessors.get(ctx);
    if (!loaded) {
      loaded = new Set();
      registeredProcessors.set(ctx, loaded);
    }
    if (!loaded.has(name)) {
      const src = buildPcmWorkletSource(name, targetRate, chunkSamples, bands, rmsGain, rmsFloor);
      const blobURL = URL.createObjectURL(new Blob([src], { type: "application/javascript" }));
      try {
        await ctx.audioWorklet.addModule(blobURL);
        loaded.add(name);
      } finally {
        URL.revokeObjectURL(blobURL);
      }
    }
    if (stopped) return { stop };

    source = ctx.createMediaStreamSource(stream);
    node = new AudioWorkletNode(ctx, name, {
      numberOfInputs: 1,
      numberOfOutputs: connectSilentOutput ? 1 : 0,
      channelCount: 1,
    });
    node.port.onmessage = (event: MessageEvent) => {
      if (stopped) return;
      const data = event.data as { pcm16?: ArrayBuffer; levels?: readonly number[] } | null;
      if (data?.pcm16 instanceof ArrayBuffer && data.pcm16.byteLength > 0)
        options.onChunk(data.pcm16, data.levels ?? []);
    };
    source.connect(node);
    if (connectSilentOutput) {
      silentGain = ctx.createGain();
      silentGain.gain.value = 0;
      node.connect(silentGain);
      silentGain.connect(ctx.destination);
    }
    return { stop };
  } catch (cause) {
    stop();
    throw cause;
  }
}

export async function startPcmStreamCapture(
  stream: MediaStream,
  handlers: {
    readonly onChunk: (pcm16: ArrayBuffer) => void;
    readonly onLevels?: (levels: readonly [number, number, number, number]) => void;
  },
): Promise<PcmStreamCaptureHandle> {
  const ctx = new AudioContext();
  let inner: PcmStreamCaptureHandle | undefined;
  let closed = false;
  const stop = () => {
    if (closed) return;
    closed = true;
    inner?.stop();
    void ctx.close().catch(() => {});
  };
  try {
    if (ctx.state === "suspended") await ctx.resume();
    inner = await attachPcmWorkletCapture(ctx, stream, {
      targetRate: TARGET_PCM_SAMPLE_RATE,
      chunkMs: 100,
      bands: 4,
      rmsGain: 4.5,
      rmsFloor: 0.2,
      connectSilentOutput: true,
      onChunk: (pcm16, levels) => {
        handlers.onChunk(pcm16);
        if (levels.length === 4) handlers.onLevels?.(levels as [number, number, number, number]);
      },
    });
    if (closed) inner.stop();
    return { stop };
  } catch (cause) {
    stop();
    throw cause;
  }
}
