import { json, readBoundedRequestBody } from "../../platform/server/http";

export type VoiceTranscriptionConfig = {
  readonly url: string;
  readonly realtimeURL?: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly mode: "cluster" | "external";
};

const LANGUAGE_RE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;
const normalizeVoiceLanguage = (raw: string | null | undefined): string | undefined => {
  const trimmed = raw?.trim();
  return trimmed && LANGUAGE_RE.test(trimmed) ? trimmed.split("-")[0] : undefined;
};
const normalizeVoicePrompt = (raw: string | null | undefined): string | undefined =>
  raw?.trim().slice(0, 500) || undefined;

export const MAX_VOICE_BYTES = 10 * 1024 * 1024;
const MAX_VOICE_SECONDS = 180;
const MAX_VOICE_MULTIPART_BYTES = MAX_VOICE_BYTES + 64 * 1024;

const EXT_BY_MIME: Readonly<Record<string, string>> = {
  "audio/webm": "webm",
  "video/webm": "webm",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/flac": "flac",
  "audio/aac": "aac",
};

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  webm: "audio/webm",
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  ogg: "audio/ogg",
  wav: "audio/wav",
  mp3: "audio/mpeg",
  flac: "audio/flac",
  aac: "audio/aac",
};

type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type ParsedUpload = { file: Blob; mediaType: string; language?: string; prompt?: string };

const voiceError = (
  code: string,
  error: string,
  status: number,
  headers?: Record<string, string>,
) => json({ code, error }, status, headers);

function createSlotQueue(maxConcurrent: number, maxQueued: number) {
  let active = 0;
  const waiters: Array<() => void> = [];
  return {
    acquire(signal: AbortSignal): Promise<boolean> {
      if (active < maxConcurrent) {
        active += 1;
        return Promise.resolve(true);
      }
      if (waiters.length >= maxQueued) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        const wake = () => {
          signal.removeEventListener("abort", onAbort);
          active += 1;
          resolve(true);
        };
        const onAbort = () => {
          const i = waiters.indexOf(wake);
          if (i !== -1) waiters.splice(i, 1);
          resolve(false);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        waiters.push(wake);
      });
    },
    release() {
      active = Math.max(0, active - 1);
      waiters.shift()?.();
    },
  };
}

async function parseVoiceUpload(request: Request): Promise<ParsedUpload | Response> {
  const body = await readBoundedRequestBody(request, { maxBytes: MAX_VOICE_MULTIPART_BYTES });
  if (!body.ok) {
    return body.reason === "too-large"
      ? voiceError("voice.clip_too_large", "Audio clip exceeds the 10 MiB limit.", 413)
      : voiceError("voice.invalid_audio", "Invalid audio upload.", 400);
  }
  const ct = request.headers.get("content-type");
  const bounded = new Request(request.url, {
    method: "POST",
    headers: ct ? { "content-type": ct } : {},
    body: body.bytes,
  });
  let form: FormData;
  try {
    form = await bounded.formData();
  } catch {
    return voiceError("voice.invalid_audio", "Invalid audio upload.", 400);
  }
  const file = form.get("file");
  if (!(file instanceof Blob))
    return voiceError("voice.invalid_audio", "Audio file is required.", 400);
  if (file.size < 1) return voiceError("voice.invalid_audio", "Audio clip is empty.", 400);
  if (file.size > MAX_VOICE_BYTES)
    return voiceError("voice.clip_too_large", "Audio clip exceeds the 10 MiB limit.", 413);

  const rawType = (file.type.split(";")[0] ?? "").trim().toLowerCase();
  const ext = file instanceof File ? (file.name.split(".").pop() ?? "").toLowerCase() : "";
  const mediaType =
    rawType && rawType !== "application/octet-stream" ? rawType : (MIME_BY_EXT[ext] ?? "");
  if (!Object.hasOwn(EXT_BY_MIME, mediaType))
    return voiceError("voice.invalid_audio", "Unsupported audio format.", 415);

  const rawLang = form.get("language");
  const rawPrompt = form.get("prompt");
  const language = typeof rawLang === "string" ? normalizeVoiceLanguage(rawLang) : undefined;
  const prompt = typeof rawPrompt === "string" ? normalizeVoicePrompt(rawPrompt) : undefined;
  return {
    file,
    mediaType,
    ...(language ? { language } : {}),
    ...(prompt ? { prompt } : {}),
  };
}

async function forwardTranscription(
  cfg: VoiceTranscriptionConfig,
  fetcher: Fetcher,
  upload: ParsedUpload,
  signal: AbortSignal,
): Promise<Response> {
  const form = new FormData();
  form.append(
    "file",
    new Blob([await upload.file.arrayBuffer()], { type: upload.mediaType }),
    `dictation.${EXT_BY_MIME[upload.mediaType] ?? "webm"}`,
  );
  form.append("model", cfg.model);
  form.append("response_format", "json");
  if (upload.language) form.append("language", upload.language);
  if (upload.prompt) form.append("prompt", upload.prompt);
  try {
    const res = await fetcher(cfg.url, {
      method: "POST",
      headers: cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {},
      body: form,
      signal,
    });
    if (!res.ok) {
      return voiceError(
        "voice.invalid_audio",
        "Voice transcription service could not process the audio clip.",
        502,
      );
    }
    const payload = (await res.json().catch(() => null)) as { text?: unknown } | null;
    if (!payload || typeof payload.text !== "string") {
      return voiceError(
        "voice.invalid_audio",
        "Voice transcription service returned an invalid response.",
        502,
      );
    }
    return json({ text: payload.text.trim() });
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
  readonly maxQueued?: number;
  readonly timeoutMS?: number;
}) {
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  const timeoutMS = options.timeoutMS ?? 30_000;
  const slots = createSlotQueue(options.maxConcurrent ?? 2, options.maxQueued ?? 16);

  return async (request: Request, _userID: string): Promise<Response | undefined> => {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/voice/status" && request.method === "GET") {
      return json({
        available: Boolean(options.config),
        mode: options.config?.mode ?? "none",
        maxBytes: MAX_VOICE_BYTES,
        maxSeconds: MAX_VOICE_SECONDS,
      });
    }
    if (pathname !== "/api/voice/transcribe") return undefined;
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const cfg = options.config;
    if (!cfg) {
      return voiceError(
        "voice.not_configured",
        "Cluster voice transcription is not enabled on this installation. Configure voice in Helm or use browser dictation.",
        503,
      );
    }
    const upload = await parseVoiceUpload(request);
    if (upload instanceof Response) return upload;

    const deadline = AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMS)]);
    if (!(await slots.acquire(deadline))) {
      return deadline.aborted
        ? voiceError(
            "voice.queue_timeout",
            "Voice transcription timed out while waiting in queue.",
            504,
          )
        : voiceError(
            "voice.queue_full",
            "Voice transcription queue is full. Wait a moment and try again.",
            429,
            { "retry-after": "2" },
          );
    }
    try {
      return await forwardTranscription(cfg, fetcher, upload, deadline);
    } finally {
      slots.release();
    }
  };
}
