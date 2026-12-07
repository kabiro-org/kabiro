import { json, readBoundedRequestBody } from "../http";

export const MAX_VOICE_BYTES = 10 * 1024 * 1024;
const MAX_VOICE_SECONDS = 180;
const MAX_CONCURRENT_TRANSCRIPTIONS = 2;
const MAX_QUEUED_TRANSCRIPTIONS = 16;
const TRANSCRIPTION_TIMEOUT_MS = 30_000;
const MAX_PROMPT_CHARS = 500;
const LANGUAGE_PATTERN = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;

const ALLOWED_AUDIO_TYPES = new Set([
  "audio/webm",
  "video/webm",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/mpeg",
  "audio/mp3",
  "audio/flac",
  "audio/aac",
]);

const EXTENSION_BY_TYPE: Readonly<Record<string, string>> = {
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

const TYPE_BY_EXTENSION: Readonly<Record<string, string>> = {
  webm: "audio/webm",
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  ogg: "audio/ogg",
  wav: "audio/wav",
  mp3: "audio/mpeg",
  flac: "audio/flac",
  aac: "audio/aac",
};

export interface VoiceTranscriptionConfig {
  readonly url: string;
  readonly realtimeURL?: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly mode: "cluster" | "external";
}

export interface VoiceRoutesOptions {
  readonly config: VoiceTranscriptionConfig | undefined;
  readonly fetcher?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly maxConcurrent?: number;
  readonly maxQueued?: number;
  readonly timeoutMS?: number;
}

function normalizeAudioType(raw: string): string {
  return (raw.split(";")[0] ?? "").trim().toLowerCase();
}

type ParsedVoiceUpload = {
  readonly file: Blob;
  readonly mediaType: string;
  readonly language?: string | undefined;
  readonly prompt?: string | undefined;
};

const MAX_VOICE_MULTIPART_BYTES = MAX_VOICE_BYTES + 64 * 1024;

async function parseVoiceUploadRequest(
  request: Request,
): Promise<{ ok: true; upload: ParsedVoiceUpload } | { ok: false; response: Response }> {
  const bodyResult = await readBoundedRequestBody(request, {
    maxBytes: MAX_VOICE_MULTIPART_BYTES,
  });
  if (!bodyResult.ok) {
    if (bodyResult.reason === "too-large") {
      return {
        ok: false,
        response: json(
          { code: "voice.clip_too_large", error: "Audio clip exceeds the 10 MiB limit." },
          413,
        ),
      };
    }
    return {
      ok: false,
      response: json({ code: "voice.invalid_audio", error: "Invalid audio upload." }, 400),
    };
  }
  const contentType = request.headers.get("content-type");
  const boundedRequest = new Request(request.url, {
    method: "POST",
    headers: contentType ? { "content-type": contentType } : {},
    body: bodyResult.bytes,
  });

  let form: FormData;
  try {
    form = await boundedRequest.formData();
  } catch {
    return {
      ok: false,
      response: json({ code: "voice.invalid_audio", error: "Invalid audio upload." }, 400),
    };
  }

  const file = form.get("file");
  if (!(file instanceof Blob)) {
    return {
      ok: false,
      response: json({ code: "voice.invalid_audio", error: "Audio file is required." }, 400),
    };
  }
  if (file.size < 1) {
    return {
      ok: false,
      response: json({ code: "voice.invalid_audio", error: "Audio clip is empty." }, 400),
    };
  }
  if (file.size > MAX_VOICE_BYTES) {
    return {
      ok: false,
      response: json(
        { code: "voice.clip_too_large", error: "Audio clip exceeds the 10 MiB limit." },
        413,
      ),
    };
  }

  const rawType = normalizeAudioType(file.type || "");
  const fileExtension =
    file instanceof File ? (file.name.split(".").pop() ?? "").toLowerCase() : "";
  const mediaType =
    rawType && rawType !== "application/octet-stream"
      ? rawType
      : (TYPE_BY_EXTENSION[fileExtension] ?? "");
  if (!ALLOWED_AUDIO_TYPES.has(mediaType)) {
    return {
      ok: false,
      response: json({ code: "voice.invalid_audio", error: "Unsupported audio format." }, 415),
    };
  }

  const rawLanguage = form.get("language");
  const language =
    typeof rawLanguage === "string" && LANGUAGE_PATTERN.test(rawLanguage.trim())
      ? rawLanguage.trim().split("-")[0]
      : undefined;

  const rawPrompt = form.get("prompt");
  const prompt =
    typeof rawPrompt === "string" && rawPrompt.trim()
      ? rawPrompt.trim().slice(0, MAX_PROMPT_CHARS)
      : undefined;

  return { ok: true, upload: { file, mediaType, language, prompt } };
}

async function sendUpstreamTranscription(
  config: VoiceTranscriptionConfig,
  fetcher: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
  upload: ParsedVoiceUpload,
  deadline: AbortSignal,
): Promise<Response> {
  const extension = EXTENSION_BY_TYPE[upload.mediaType] ?? "webm";
  const upstreamForm = new FormData();
  upstreamForm.append(
    "file",
    new Blob([await upload.file.arrayBuffer()], { type: upload.mediaType }),
    `dictation.${extension}`,
  );
  upstreamForm.append("model", config.model);
  upstreamForm.append("response_format", "json");
  if (upload.language) upstreamForm.append("language", upload.language);
  if (upload.prompt) upstreamForm.append("prompt", upload.prompt);

  const headers: Record<string, string> = {};
  if (config.apiKey) headers["authorization"] = `Bearer ${config.apiKey}`;

  try {
    const response = await fetcher(config.url, {
      method: "POST",
      headers,
      body: upstreamForm,
      signal: deadline,
    });
    if (!response.ok) {
      return json(
        {
          code: "voice.invalid_audio",
          error: "Voice transcription service could not process the audio clip.",
        },
        502,
      );
    }
    const payload = (await response.json().catch(() => null)) as { text?: unknown } | null;
    if (!payload || typeof payload.text !== "string") {
      return json(
        {
          code: "voice.invalid_audio",
          error: "Voice transcription service returned an invalid response.",
        },
        502,
      );
    }
    return json({ text: payload.text.trim() });
  } catch {
    return json(
      {
        code: "voice.service_unreachable",
        error: "Voice transcription timed out or is unavailable.",
      },
      504,
    );
  }
}

export function createVoiceRoutes(options: VoiceRoutesOptions) {
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  const maxConcurrent = options.maxConcurrent ?? MAX_CONCURRENT_TRANSCRIPTIONS;
  const maxQueued = options.maxQueued ?? MAX_QUEUED_TRANSCRIPTIONS;
  const timeoutMS = options.timeoutMS ?? TRANSCRIPTION_TIMEOUT_MS;
  let active = 0;
  const waiters: Array<() => void> = [];

  async function acquireSlot(signal: AbortSignal): Promise<boolean> {
    if (active < maxConcurrent) {
      active += 1;
      return true;
    }
    if (waiters.length >= maxQueued) return false;
    return new Promise<boolean>((resolve) => {
      const wake = () => {
        signal.removeEventListener("abort", onAbort);
        active += 1;
        resolve(true);
      };
      const onAbort = () => {
        const index = waiters.indexOf(wake);
        if (index !== -1) waiters.splice(index, 1);
        resolve(false);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      waiters.push(wake);
    });
  }

  function releaseSlot() {
    active = Math.max(0, active - 1);
    const next = waiters.shift();
    if (next) next();
  }

  return async (request: Request, _userID: string): Promise<Response | undefined> => {
    const pathname = new URL(request.url).pathname;

    if (pathname === "/api/voice/status" && request.method === "GET") {
      return json({
        available: Boolean(options.config),
        streaming: Boolean(options.config),
        mode: options.config?.mode ?? "none",
        maxBytes: MAX_VOICE_BYTES,
        maxSeconds: MAX_VOICE_SECONDS,
      });
    }

    if (pathname !== "/api/voice/transcribe") return undefined;
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);

    const config = options.config;
    if (!config) {
      return json(
        {
          code: "voice.not_configured",
          error:
            "Cluster voice transcription is not enabled on this installation. Configure voice in Helm or use browser dictation.",
        },
        503,
      );
    }

    const parsed = await parseVoiceUploadRequest(request);
    if (!parsed.ok) return parsed.response;

    const deadline = AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMS)]);
    const acquired = await acquireSlot(deadline);
    if (!acquired) {
      if (deadline.aborted) {
        return json(
          {
            code: "voice.queue_timeout",
            error: "Voice transcription timed out while waiting in queue.",
          },
          504,
        );
      }
      return json(
        {
          code: "voice.queue_full",
          error: "Voice transcription queue is full. Wait a moment and try again.",
        },
        429,
        { "retry-after": "2" },
      );
    }

    try {
      return await sendUpstreamTranscription(config, fetcher, parsed.upload, deadline);
    } finally {
      releaseSlot();
    }
  };
}
