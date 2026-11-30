import { expect, test } from "bun:test";
import { createVoiceRoutes, MAX_VOICE_BYTES } from "./routes";

function makeAudioRequest(
  bytes: Uint8Array<ArrayBuffer>,
  type = "audio/webm;codecs=opus",
  extra?: Record<string, string>,
  filename = "clip.webm",
) {
  const form = new FormData();
  form.append("file", new File([bytes], filename, { type }), filename);
  if (extra) {
    for (const [k, v] of Object.entries(extra)) form.append(k, v);
  }
  return new Request("https://kabiro.example/api/voice/transcribe", {
    method: "POST",
    body: form,
  });
}

test("voice status reports unavailable when no transcription backend is configured", async () => {
  const routes = createVoiceRoutes({ config: undefined });
  const response = await routes(new Request("https://kabiro.example/api/voice/status"), "user-1");
  expect(response?.status).toBe(200);
  expect(await response?.json()).toEqual({
    available: false,
    streaming: false,
    mode: "none",
    maxBytes: MAX_VOICE_BYTES,
    maxSeconds: 180,
  });

  const transcribe = await routes(makeAudioRequest(new Uint8Array([1, 2, 3])), "user-1");
  expect(transcribe?.status).toBe(503);
  expect(await transcribe?.json()).toMatchObject({
    code: "voice.not_configured",
    error: expect.stringContaining("Cluster voice transcription is not enabled"),
  });
});

test("voice routes validate audio format, emptiness, and size bounds", async () => {
  const routes = createVoiceRoutes({
    config: {
      url: "http://voice.internal:8000/v1/audio/transcriptions",
      model: "Systran/faster-distil-whisper-small.en",
      mode: "cluster",
    },
    fetcher: async () => new Response(JSON.stringify({ text: "should not reach" })),
  });

  const empty = await routes(makeAudioRequest(new Uint8Array([])), "user-1");
  expect(empty?.status).toBe(400);
  expect(await empty?.json()).toMatchObject({ code: "voice.invalid_audio" });

  const badType = await routes(
    makeAudioRequest(new Uint8Array([1, 2]), "text/plain", undefined, "note.txt"),
    "user-1",
  );
  expect(badType?.status).toBe(415);
  expect(await badType?.json()).toMatchObject({ code: "voice.invalid_audio" });

  const huge = await routes(makeAudioRequest(new Uint8Array(MAX_VOICE_BYTES + 1)), "user-1");
  expect(huge?.status).toBe(413);
  expect(await huge?.json()).toMatchObject({ code: "voice.clip_too_large" });
});

test("voice transcription forwards OpenAI-compatible multipart form and returns trimmed text", async () => {
  const captured: {
    url: string;
    auth: string | null;
    model: FormDataEntryValue | null;
    language: FormDataEntryValue | null;
  } = {
    url: "",
    auth: null,
    model: null,
    language: null,
  };

  const routes = createVoiceRoutes({
    config: {
      url: "http://voice.internal:8000/v1/audio/transcriptions",
      model: "nvidia/parakeet-tdt-0.6b-v3",
      apiKey: "secret-token",
      mode: "cluster",
    },
    fetcher: async (input, init) => {
      captured.url = String(input);
      captured.auth = new Headers(init?.headers).get("authorization");
      const form = init?.body as FormData;
      captured.model = form.get("model");
      captured.language = form.get("language");
      return new Response(JSON.stringify({ text: "  Fix the invoice export button  " }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const status = await routes(new Request("https://kabiro.example/api/voice/status"), "user-1");
  expect(await status?.json()).toMatchObject({
    available: true,
    streaming: true,
    mode: "cluster",
  });

  const response = await routes(
    makeAudioRequest(new Uint8Array([1, 2, 3, 4]), "audio/webm;codecs=opus", {
      language: "en-US",
    }),
    "user-1",
  );
  expect(response?.status).toBe(200);
  expect(await response?.json()).toEqual({ text: "Fix the invoice export button" });
  expect(captured.url).toBe("http://voice.internal:8000/v1/audio/transcriptions");
  expect(captured.auth).toBe("Bearer secret-token");
  expect(captured.model).toBe("nvidia/parakeet-tdt-0.6b-v3");
  expect(captured.language).toBe("en");
});

test("voice transcription queues concurrent multi-session requests smoothly and rejects when queue is full", async () => {
  const releases: Array<() => void> = [];
  let startedCount = 0;
  let firstStarted!: () => void;
  const waitFirst = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });

  const routes = createVoiceRoutes({
    config: {
      url: "http://voice.internal:8000/v1/audio/transcriptions",
      model: "whisper-1",
      mode: "cluster",
    },
    maxConcurrent: 1,
    maxQueued: 1,
    fetcher: async () => {
      startedCount += 1;
      const idx = startedCount;
      if (idx === 1) firstStarted();
      await new Promise<void>((resolve) => releases.push(resolve));
      return new Response(JSON.stringify({ text: `session-${idx}` }), { status: 200 });
    },
  });

  // Session 1 runs immediately; Session 2 queues smoothly; Session 3 overflows maxQueued=1 -> 429
  const first = routes(makeAudioRequest(new Uint8Array([1, 2, 3])), "user-1");
  await waitFirst;
  const second = routes(makeAudioRequest(new Uint8Array([1, 2, 3])), "user-2");
  // Let second enqueue its waiter after formData()
  await new Promise((resolve) => setTimeout(resolve, 10));
  const third = await routes(makeAudioRequest(new Uint8Array([1, 2, 3])), "user-3");
  expect(third?.status).toBe(429);
  expect(await third?.json()).toMatchObject({ code: "voice.queue_full" });

  // Release session 1 -> session 2 starts and completes cleanly!
  releases.shift()?.();
  const firstResponse = await first;
  expect(await firstResponse?.json()).toEqual({ text: "session-1" });

  await new Promise((resolve) => setTimeout(resolve, 10));
  releases.shift()?.();
  const secondResponse = await second;
  expect(secondResponse?.status).toBe(200);
  expect(await secondResponse?.json()).toEqual({ text: "session-2" });
});
