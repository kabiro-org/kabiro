export const TARGET_PCM_SAMPLE_RATE = 24_000;
export const PCM_CHUNK_SAMPLES = 2_400; // 100ms at 24 kHz = 4,800 bytes PCM16 LE

export interface PcmStreamCaptureHandlers {
  readonly onChunk: (pcm16: ArrayBuffer) => void;
  readonly onLevels?: (levels: readonly [number, number, number, number]) => void;
}

export interface PcmStreamCaptureHandle {
  readonly stop: () => void;
}

const WORKLET_PROCESSOR_NAME = "kabiro-pcm16-processor";

const PCM16_WORKLET_SOURCE = `
const TARGET_RATE = ${TARGET_PCM_SAMPLE_RATE};
const CHUNK_SAMPLES = ${PCM_CHUNK_SAMPLES};

class KabiroPcm16Processor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._phase = 0;
    this._prev = 0;
    this._hasPrev = false;
    this._buffer = new ArrayBuffer(CHUNK_SAMPLES * 2);
    this._view = new DataView(this._buffer);
    this._count = 0;
    this._bandSq = [0, 0, 0, 0];
    this._bandN = [0, 0, 0, 0];
    this._active = true;
    this.port.onmessage = (event) => {
      if (event.data === "stop") {
        this._flushRemaining();
        this._active = false;
      }
    };
  }

  _emitChunk(sampleCount) {
    const levels = [0.2, 0.2, 0.2, 0.2];
    for (let b = 0; b < 4; b += 1) {
      const n = this._bandN[b];
      const rms = n > 0 ? Math.sqrt(this._bandSq[b] / n) : 0;
      levels[b] = Math.max(0.2, Math.min(1, 0.2 + rms * 4.5));
      this._bandSq[b] = 0;
      this._bandN[b] = 0;
    }
    const out =
      sampleCount === CHUNK_SAMPLES ? this._buffer : this._buffer.slice(0, sampleCount * 2);
    this.port.postMessage({ pcm16: out, levels }, [out]);
    this._buffer = new ArrayBuffer(CHUNK_SAMPLES * 2);
    this._view = new DataView(this._buffer);
    this._count = 0;
  }

  _flushRemaining() {
    if (this._count > 0) {
      this._emitChunk(this._count);
    }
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
      const s1 = channel[idx];
      const sample = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
      const int16 =
        sample < 0
          ? Math.max(-32768, Math.round(sample * 32768))
          : Math.min(32767, Math.round(sample * 32767));
      this._view.setInt16(this._count * 2, int16, true);
      const band = Math.min(3, Math.floor((this._count * 4) / CHUNK_SAMPLES));
      this._bandSq[band] += sample * sample;
      this._bandN[band] += 1;
      this._count += 1;
      if (this._count >= CHUNK_SAMPLES) {
        this._emitChunk(CHUNK_SAMPLES);
      }
      this._phase += ratio;
    }

    this._prev = channel[len - 1];
    this._hasPrev = true;
    this._phase -= len;
    return true;
  }
}

registerProcessor(${JSON.stringify(WORKLET_PROCESSOR_NAME)}, KabiroPcm16Processor);
`;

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
 * Downsamples a mono Float32 PCM buffer to 24 kHz 16-bit signed little-endian PCM.
 */
export function resampleFloat32ToPcm16(
  input: Float32Array,
  inputSampleRate: number,
  targetSampleRate = TARGET_PCM_SAMPLE_RATE,
): ArrayBuffer {
  if (input.length === 0 || inputSampleRate <= 0 || targetSampleRate <= 0) {
    return new ArrayBuffer(0);
  }
  const ratio = inputSampleRate / targetSampleRate;
  const outputLength = Math.max(1, Math.floor(input.length / ratio));
  const buffer = new ArrayBuffer(outputLength * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < outputLength; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = input[idx] ?? 0;
    const s1 = input[Math.min(idx + 1, input.length - 1)] ?? s0;
    const clamped = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
    const int16 =
      clamped < 0
        ? Math.max(-32768, Math.round(clamped * 32768))
        : Math.min(32767, Math.round(clamped * 32767));
    view.setInt16(i * 2, int16, true);
  }
  return buffer;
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
  const blob = new Blob([PCM16_WORKLET_SOURCE], { type: "application/javascript" });
  const blobURL = URL.createObjectURL(blob);
  let blobRevoked = false;
  const revokeBlob = () => {
    if (blobRevoked) return;
    blobRevoked = true;
    URL.revokeObjectURL(blobURL);
  };

  let source: MediaStreamAudioSourceNode | undefined;
  let workletNode: AudioWorkletNode | undefined;
  let silentGain: GainNode | undefined;
  let stopped = false;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    revokeBlob();
    if (workletNode) {
      try {
        workletNode.port.postMessage("stop");
      } catch {
        // Worklet port may already be detached on teardown.
      }
      workletNode.port.onmessage = null;
      try {
        workletNode.disconnect();
      } catch {
        // Audio node may already be disconnected.
      }
      workletNode = undefined;
    }
    if (source) {
      try {
        source.disconnect();
      } catch {
        // MediaStreamSource may already be disconnected.
      }
      source = undefined;
    }
    if (silentGain) {
      try {
        silentGain.disconnect();
      } catch {
        // GainNode may already be disconnected.
      }
      silentGain = undefined;
    }
    void ctx.close().catch(() => {});
  };

  try {
    if (ctx.state === "suspended") {
      await ctx.resume();
    }
    await ctx.audioWorklet.addModule(blobURL);
    revokeBlob();

    if (stopped) return { stop };

    source = ctx.createMediaStreamSource(stream);
    workletNode = new AudioWorkletNode(ctx, WORKLET_PROCESSOR_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
    });
    silentGain = ctx.createGain();
    silentGain.gain.value = 0;

    workletNode.port.onmessage = (event: MessageEvent) => {
      if (stopped) return;
      const data = event.data as {
        pcm16?: ArrayBuffer;
        levels?: readonly [number, number, number, number];
      } | null;
      if (!data) return;
      if (data.pcm16 instanceof ArrayBuffer && data.pcm16.byteLength > 0) {
        handlers.onChunk(data.pcm16);
      }
      if (data.levels && data.levels.length === 4) {
        handlers.onLevels?.(data.levels);
      }
    };

    source.connect(workletNode);
    workletNode.connect(silentGain);
    silentGain.connect(ctx.destination);

    return { stop };
  } catch (cause) {
    stop();
    throw cause;
  }
}
