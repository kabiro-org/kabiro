export const TARGET_PCM_SAMPLE_RATE = 24_000;
export const PCM_CHUNK_SAMPLES = 2_400; // 100ms at 24 kHz = 4,800 bytes PCM16 LE

export interface PcmWorkletCaptureOptions {
  readonly targetRate?: number;
  readonly chunkMs?: number;
  readonly bands?: number;
  readonly rmsGain?: number;
  readonly rmsFloor?: number;
  readonly connectSilentOutput?: boolean;
  readonly onChunk: (pcm16: ArrayBuffer, levels: readonly number[]) => void;
}

export interface PcmStreamCaptureHandlers {
  readonly onChunk: (pcm16: ArrayBuffer) => void;
  readonly onLevels?: (levels: readonly [number, number, number, number]) => void;
}

export interface PcmStreamCaptureHandle {
  readonly stop: () => void;
}

const registeredProcessors = new WeakMap<AudioContext, Set<string>>();

export function tryIgnore(fn: () => void): void {
  try {
    fn();
  } catch {
    // Teardown/audio/socket calls may throw if already closed or disconnected.
  }
}

function safeDisconnect(node: AudioNode | undefined): void {
  if (!node) return;
  tryIgnore(() => node.disconnect());
}

function buildPcmWorkletSource(
  name: string,
  targetRate: number,
  chunkSamples: number,
  bands: number,
  rmsGain: number,
  rmsFloor: number,
): string {
  return `
const TARGET_RATE = ${targetRate};
const CHUNK_SAMPLES = ${chunkSamples};
const BANDS = ${bands};
const RMS_GAIN = ${rmsGain};
const RMS_FLOOR = ${rmsFloor};

class KabiroPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._phase = 0;
    this._prev = 0;
    this._hasPrev = false;
    this._active = true;
    this._resetChunk();
    this.port.onmessage = (event) => {
      if (event.data === "stop") {
        if (this._count > 0) this._emit(this._count);
        this._active = false;
      }
    };
  }

  _resetChunk() {
    this._buffer = new ArrayBuffer(CHUNK_SAMPLES * 2);
    this._view = new DataView(this._buffer);
    this._count = 0;
    this._bandSq = new Float64Array(BANDS);
    this._bandN = new Uint32Array(BANDS);
  }

  _emit(sampleCount) {
    const levels = new Array(BANDS);
    for (let b = 0; b < BANDS; b += 1) {
      const n = this._bandN[b];
      const rms = n > 0 ? Math.sqrt(this._bandSq[b] / n) : 0;
      levels[b] = Math.max(RMS_FLOOR, Math.min(1, RMS_FLOOR + rms * RMS_GAIN));
    }
    const out = sampleCount === CHUNK_SAMPLES ? this._buffer : this._buffer.slice(0, sampleCount * 2);
    this.port.postMessage({ pcm16: out, levels }, [out]);
    this._resetChunk();
  }

  process(inputs) {
    if (!this._active) return false;
    const channel = inputs[0] && inputs[0][0];
    if (!channel || channel.length === 0) return true;
    const ratio = sampleRate / TARGET_RATE;
    if (!(ratio > 0)) return true;

    const len = channel.length;
    while (this._phase < len) {
      const idx = Math.floor(this._phase);
      const frac = this._phase - idx;
      const s0 = idx === 0 ? (this._hasPrev ? this._prev : channel[0]) : channel[idx - 1];
      const sample = Math.max(-1, Math.min(1, s0 + (channel[idx] - s0) * frac));
      const int16 =
        sample < 0
          ? Math.max(-32768, Math.round(sample * 32768))
          : Math.min(32767, Math.round(sample * 32767));
      this._view.setInt16(this._count * 2, int16, true);
      const band = BANDS === 1 ? 0 : Math.min(BANDS - 1, Math.floor((this._count * BANDS) / CHUNK_SAMPLES));
      this._bandSq[band] += sample * sample;
      this._bandN[band] += 1;
      this._count += 1;
      if (this._count >= CHUNK_SAMPLES) this._emit(CHUNK_SAMPLES);
      this._phase += ratio;
    }

    this._prev = channel[len - 1];
    this._hasPrev = true;
    this._phase -= len;
    return true;
  }
}

registerProcessor(${JSON.stringify(name)}, KabiroPcmProcessor);
`;
}

export function canStreamPcmAudio(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof WebSocket !== "undefined" &&
    typeof AudioContext !== "undefined" &&
    typeof AudioWorkletNode !== "undefined" &&
    typeof Blob !== "undefined" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function" &&
    Boolean(navigator.mediaDevices?.getUserMedia)
  );
}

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
  const chunkMs = options.chunkMs ?? 100;
  const chunkSamples = Math.max(1, Math.round((targetRate * chunkMs) / 1000));
  const bands = Math.max(1, options.bands ?? 4);
  const rmsGain = options.rmsGain ?? 4.5;
  const rmsFloor = options.rmsFloor ?? 0.2;
  const connectSilentOutput = options.connectSilentOutput ?? true;
  const processorName = `kabiro-pcm-${targetRate}-${chunkSamples}-${bands}-${Math.round(rmsGain * 10)}-${Math.round(rmsFloor * 100)}`;

  let source: MediaStreamAudioSourceNode | undefined;
  let workletNode: AudioWorkletNode | undefined;
  let silentGain: GainNode | undefined;
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (workletNode) {
      try {
        workletNode.port.postMessage("stop");
      } catch {
        // Worklet port may already be detached on teardown.
      }
      workletNode.port.onmessage = null;
      safeDisconnect(workletNode);
      workletNode = undefined;
    }
    safeDisconnect(source);
    source = undefined;
    safeDisconnect(silentGain);
    silentGain = undefined;
  };

  try {
    let loaded = registeredProcessors.get(ctx);
    if (!loaded) {
      loaded = new Set();
      registeredProcessors.set(ctx, loaded);
    }
    if (!loaded.has(processorName)) {
      const workletSource = buildPcmWorkletSource(
        processorName,
        targetRate,
        chunkSamples,
        bands,
        rmsGain,
        rmsFloor,
      );
      const blobURL = URL.createObjectURL(
        new Blob([workletSource], { type: "application/javascript" }),
      );
      try {
        await ctx.audioWorklet.addModule(blobURL);
        loaded.add(processorName);
      } finally {
        URL.revokeObjectURL(blobURL);
      }
    }

    if (stopped) return { stop };

    source = ctx.createMediaStreamSource(stream);
    workletNode = new AudioWorkletNode(ctx, processorName, {
      numberOfInputs: 1,
      numberOfOutputs: connectSilentOutput ? 1 : 0,
      channelCount: 1,
    });
    workletNode.port.onmessage = (event: MessageEvent) => {
      if (stopped) return;
      const data = event.data as { pcm16?: ArrayBuffer; levels?: readonly number[] } | null;
      if (data?.pcm16 instanceof ArrayBuffer && data.pcm16.byteLength > 0) {
        options.onChunk(data.pcm16, data.levels ?? []);
      }
    };

    source.connect(workletNode);
    if (connectSilentOutput) {
      silentGain = ctx.createGain();
      silentGain.gain.value = 0;
      workletNode.connect(silentGain);
      silentGain.connect(ctx.destination);
    }

    return { stop };
  } catch (cause) {
    stop();
    throw cause;
  }
}

/**
 * Captures mono 24 kHz PCM16 LE chunks (~100ms each) from a MediaStream using an
 * inline Blob-URL AudioWorkletProcessor, along with 4-bar RMS level estimates.
 */
export async function startPcmStreamCapture(
  stream: MediaStream,
  handlers: PcmStreamCaptureHandlers,
): Promise<PcmStreamCaptureHandle> {
  const ctx = new AudioContext();
  let inner: PcmStreamCaptureHandle | undefined;
  let closed = false;
  const stop = () => {
    if (closed) return;
    closed = true;
    inner?.stop();
    void ctx.close().catch(() => {
      // Context may already be closed during teardown.
    });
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
        if (levels.length === 4) {
          handlers.onLevels?.(levels as [number, number, number, number]);
        }
      },
    });
    if (closed) inner.stop();
    return { stop };
  } catch (cause) {
    stop();
    throw cause;
  }
}
