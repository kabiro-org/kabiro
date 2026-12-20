import { json, readBoundedRequestBody } from "../../platform/server/http";

export type VoiceTranscriptionConfig = {
  readonly url: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly mode: "cluster" | "external";
};

export const MAX_VOICE_BYTES = 10 * 1024 * 1024;
const LANGUAGE_RE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;
const AUDIO_MIME_RE =
  /^(?:audio\/(?:webm|mp4|m4a|x-m4a|ogg|wav|x-wav|wave|mpeg|mp3|flac|aac)|video\/webm)$/;
const AUDIO_EXT_RE = /\.(?:webm|m4a|mp4|ogg|wav|mp3|flac|aac)$/i;

type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const voiceError = (
  code: string,
  error: string,
  status: number,
  headers?: Record<string, string>,
) => json({ code, error }, status, headers);

async function parseVoiceUpload(
  request: Request,
): Promise<
  { ok: true; form: FormData; file: Blob; filename: string } | { ok: false; response: Response }
> {
  const bounded = await readBoundedRequestBody(request, {
    maxBytes: MAX_VOICE_BYTES + 64 * 1024,
    signal: request.signal,
  });
  if (!bounded.ok)
    return {
      ok: false,
      response:
        bounded.reason === "too-large"
          ? voiceError("voice.clip_too_large", "Audio clip exceeds the 10 MiB limit.", 413)
          : voiceError("voice.invalid_audio", "Invalid audio upload.", 400),
    };
  let form: FormData;
  try {
    const ct = request.headers.get("content-type");
    form = await new Response(bounded.bytes, {
      headers: ct ? { "content-type": ct } : {},
    }).formData();
  } catch {
    return { ok: false, response: voiceError("voice.invalid_audio", "Invalid audio upload.", 400) };
  }
  const file = form.get("file");
  if (!(file instanceof Blob))
    return {
      ok: false,
      response: voiceError("voice.invalid_audio", "Audio file is required.", 400),
    };
  if (file.size < 1)
    return { ok: false, response: voiceError("voice.invalid_audio", "Audio clip is empty.", 400) };
  if (file.size > MAX_VOICE_BYTES)
    return {
      ok: false,
      response: voiceError("voice.clip_too_large", "Audio clip exceeds the 10 MiB limit.", 413),
    };
  const rawType = (file.type.split(";")[0] ?? "").trim().toLowerCase();
  const filename = file instanceof File && file.name ? file.name : "dictation.webm";
  const supported =
    rawType && rawType !== "application/octet-stream"
      ? AUDIO_MIME_RE.test(rawType)
      : AUDIO_EXT_RE.test(filename);
  return supported
    ? { ok: true, form, file, filename }
    : { ok: false, response: voiceError("voice.invalid_audio", "Unsupported audio format.", 415) };
}

async function forwardVoice(
  fetcher: Fetcher,
  cfg: VoiceTranscriptionConfig,
  parsed: { form: FormData; file: Blob; filename: string },
  signal: AbortSignal,
  timeoutMS: number,
) {
  const outgoing = new FormData();
  outgoing.append("file", parsed.file, parsed.filename);
  outgoing.append("model", cfg.model);
  outgoing.append("response_format", "json");
  const rawLang =
    typeof parsed.form.get("language") === "string"
      ? String(parsed.form.get("language")).trim()
      : "";
  if (LANGUAGE_RE.test(rawLang)) outgoing.append("language", rawLang.split("-")[0] as string);
  const prompt =
    typeof parsed.form.get("prompt") === "string"
      ? String(parsed.form.get("prompt")).trim().slice(0, 500)
      : "";
  if (prompt) outgoing.append("prompt", prompt);
  try {
    const res = await fetcher(cfg.url, {
      method: "POST",
      headers: cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {},
      body: outgoing,
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMS)]),
    });
    if (!res.ok)
      return voiceError(
        "voice.invalid_audio",
        "Voice transcription service could not process the audio clip.",
        502,
      );
    const payload = (await res.json().catch(() => null)) as { text?: unknown } | null;
    return typeof payload?.text === "string"
      ? json({ text: payload.text.trim() })
      : voiceError(
          "voice.invalid_audio",
          "Voice transcription service returned an invalid response.",
          502,
        );
  } catch {
    return voiceError(
      "voice.service_unreachable",
      "Voice transcription timed out or is unavailable.",
      504,
    );
  }
}

export function createVoiceRoutes(options: {
  readonly config: VoiceTranscriptionConfig | undefined;
  readonly fetcher?: Fetcher;
  readonly maxConcurrent?: number;
  readonly timeoutMS?: number;
}) {
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  const timeoutMS = options.timeoutMS ?? 30_000;
  const maxConcurrent = options.maxConcurrent ?? 2;
  let active = 0;

  return async (request: Request, _userID: string): Promise<Response | undefined> => {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/voice/status" && request.method === "GET")
      return json({
        available: Boolean(options.config),
        mode: options.config?.mode ?? "none",
        maxBytes: MAX_VOICE_BYTES,
        maxSeconds: 180,
      });
    if (pathname !== "/api/voice/transcribe") return undefined;
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const cfg = options.config;
    if (!cfg)
      return voiceError(
        "voice.not_configured",
        "Cluster voice transcription is not enabled on this installation. Configure voice in Helm or use browser dictation.",
        503,
      );
    const parsed = await parseVoiceUpload(request);
    if (!parsed.ok) return parsed.response;
    if (active >= maxConcurrent)
      return voiceError(
        "voice.queue_full",
        "Voice transcription queue is full. Wait a moment and try again.",
        429,
        { "retry-after": "2" },
      );
    active += 1;
    try {
      return await forwardVoice(fetcher, cfg, parsed, request.signal, timeoutMS);
    } finally {
      active -= 1;
    }
  };
}
