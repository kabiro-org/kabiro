import { json, readBoundedRequestBody } from "../../platform/server/http";

export const MAX_VOICE_BYTES = 10 * 1024 * 1024;
export const MAX_VOICE_SECONDS = 180;

const TARGET_SAMPLE_RATE = 16_000;
const BYTES_PER_SECOND = TARGET_SAMPLE_RATE * 2;
const WAV_MIME_RE = /^audio\/(?:wav|x-wav|wave)$/;

type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const voiceErr = (code: string, error: string, status: number, headers?: Record<string, string>) =>
  json({ code, error }, status, headers);

function validateWavPcm16k(bytes: Uint8Array): "ok" | "invalid" | "too-large" {
  if (bytes.byteLength <= 44) return "invalid";
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (off: number) =>
    String.fromCharCode(
      bytes[off] ?? 0,
      bytes[off + 1] ?? 0,
      bytes[off + 2] ?? 0,
      bytes[off + 3] ?? 0,
    );
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE" || tag(12) !== "fmt " || tag(36) !== "data")
    return "invalid";
  if (
    view.getUint32(16, true) !== 16 ||
    view.getUint16(20, true) !== 1 ||
    view.getUint16(22, true) !== 1 ||
    view.getUint32(24, true) !== TARGET_SAMPLE_RATE ||
    view.getUint16(34, true) !== 16
  )
    return "invalid";
  const dataBytes = view.getUint32(40, true);
  if (dataBytes === 0 || dataBytes % 2 !== 0 || 44 + dataBytes > bytes.byteLength) return "invalid";
  if (dataBytes / BYTES_PER_SECOND > MAX_VOICE_SECONDS) return "too-large";
  return "ok";
}

async function readWavUpload(request: Request): Promise<Uint8Array<ArrayBuffer> | Response> {
  const mime = (request.headers.get("content-type")?.split(";")[0] ?? "").trim().toLowerCase();
  if (mime && !WAV_MIME_RE.test(mime))
    return voiceErr("voice.invalid_audio", "Unsupported audio format.", 415);
  const bounded = await readBoundedRequestBody(request, {
    maxBytes: MAX_VOICE_BYTES,
    timeoutMs: 15_000,
    signal: request.signal,
  });
  if (!bounded.ok)
    return bounded.reason === "too-large"
      ? voiceErr("voice.clip_too_large", "Audio clip exceeds the 10 MiB limit.", 413)
      : voiceErr("voice.invalid_audio", "Invalid audio upload.", 400);
  if (bounded.bytes.byteLength === 0)
    return voiceErr("voice.invalid_audio", "Audio clip is empty.", 400);
  const check = validateWavPcm16k(bounded.bytes);
  if (check === "too-large")
    return voiceErr("voice.clip_too_large", "Audio clip exceeds the 3 minute limit.", 413);
  if (check !== "ok") return voiceErr("voice.invalid_audio", "Unsupported audio format.", 415);
  return bounded.bytes;
}

async function forwardWav(
  fetcher: Fetcher,
  url: string,
  wav: Uint8Array<ArrayBuffer>,
  signal: AbortSignal,
  timeoutMS: number,
): Promise<Response> {
  const form = new FormData();
  form.append("file", new Blob([wav], { type: "audio/wav" }), "dictation.wav");
  form.append("response_format", "json");
  try {
    const res = await fetcher(url, {
      method: "POST",
      body: form,
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMS)]),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return voiceErr(
        "voice.invalid_audio",
        "Voice transcription service could not process the audio clip.",
        502,
      );
    }
    const payload = (await res.json().catch(() => null)) as { text?: unknown } | null;
    return typeof payload?.text === "string"
      ? json({ text: payload.text.trim() })
      : voiceErr(
          "voice.invalid_audio",
          "Voice transcription service returned an invalid response.",
          502,
        );
  } catch {
    return voiceErr(
      "voice.service_unreachable",
      "Voice transcription timed out or is unavailable.",
      504,
    );
  }
}

export function createVoiceRoutes(options: {
  readonly url: string | undefined;
  readonly fetcher?: Fetcher;
  readonly maxConcurrent?: number;
  readonly timeoutMS?: number;
}) {
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  const timeoutMS = options.timeoutMS ?? 30_000;
  const maxConcurrent = options.maxConcurrent ?? 2;
  let active = 0;
  const activeUsers = new Set<string>();

  return async (request: Request, userID: string): Promise<Response | undefined> => {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/voice/status" && request.method === "GET")
      return json({
        available: Boolean(options.url),
        maxBytes: MAX_VOICE_BYTES,
        maxSeconds: MAX_VOICE_SECONDS,
      });
    if (pathname !== "/api/voice/transcribe") return undefined;
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    if (!options.url)
      return voiceErr(
        "voice.not_configured",
        "Cluster voice transcription is not enabled on this installation. Configure voice in Helm or use browser dictation.",
        503,
      );
    if (active >= maxConcurrent || activeUsers.has(userID))
      return voiceErr(
        "voice.queue_full",
        "Voice transcription queue is full. Wait a moment and try again.",
        429,
        { "retry-after": "2" },
      );
    active++;
    activeUsers.add(userID);
    try {
      const wav = await readWavUpload(request);
      if (wav instanceof Response) return wav;
      return await forwardWav(fetcher, options.url, wav, request.signal, timeoutMS);
    } finally {
      activeUsers.delete(userID);
      active--;
    }
  };
}
