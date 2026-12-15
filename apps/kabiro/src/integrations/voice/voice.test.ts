import { describe, expect, test } from "bun:test";
import { int16ToBase64, pcm24kBase64ToFloat32 } from "./duplex-audio";
import { createVoiceRoutes, MAX_VOICE_BYTES } from "./routes";

function makeAudioRequest(
  bytes: Uint8Array<ArrayBuffer>,
  type = "audio/webm;codecs=opus",
  extra?: Record<string, string>,
  filename = "clip.webm",
) {
  const form = new FormData();
  form.append("file", new File([bytes], filename, { type }), filename);
  if (extra) for (const [k, v] of Object.entries(extra)) form.append(k, v);
  return new Request("https://kabiro.example/api/voice/transcribe", { method: "POST", body: form });
}

describe("voice HTTP routes", () => {
  test("reports unavailable state, validates audio bounds/types, forwards multipart transcription, and queues concurrency", async () => {
    const unconfigured = createVoiceRoutes({ config: undefined });
    const statusOff = await unconfigured(
      new Request("https://kabiro.example/api/voice/status"),
      "user-1",
    );
    expect(statusOff?.status).toBe(200);
    expect(await statusOff?.json()).toEqual({
      available: false,
      mode: "none",
      maxBytes: MAX_VOICE_BYTES,
      maxSeconds: 180,
    });
    const transOff = await unconfigured(makeAudioRequest(new Uint8Array([1, 2, 3])), "user-1");
    expect(transOff?.status).toBe(503);
    expect(await transOff?.json()).toMatchObject({
      code: "voice.not_configured",
      error: expect.stringContaining("Cluster voice transcription is not enabled"),
    });

    const validationRoutes = createVoiceRoutes({
      config: {
        url: "http://voice.internal:8000/v1/audio/transcriptions",
        model: "Systran/faster-distil-whisper-small.en",
        mode: "cluster",
      },
      fetcher: async () => new Response(JSON.stringify({ text: "should not reach" })),
    });
    for (const [req, status, code] of [
      [makeAudioRequest(new Uint8Array([])), 400, "voice.invalid_audio"],
      [
        makeAudioRequest(new Uint8Array([1, 2]), "text/plain", undefined, "note.txt"),
        415,
        "voice.invalid_audio",
      ],
      [makeAudioRequest(new Uint8Array(MAX_VOICE_BYTES + 1)), 413, "voice.clip_too_large"],
    ] as const) {
      const res = await validationRoutes(req, "user-1");
      expect(res?.status).toBe(status);
      expect(await res?.json()).toMatchObject({ code });
    }

    const captured = {
      url: "",
      auth: null as string | null,
      model: null as FormDataEntryValue | null,
      language: null as FormDataEntryValue | null,
    };
    const okRoutes = createVoiceRoutes({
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
        return Response.json({ text: "  Fix the invoice export button  " });
      },
    });
    expect(
      await (
        await okRoutes(new Request("https://kabiro.example/api/voice/status"), "user-1")
      )?.json(),
    ).toMatchObject({
      available: true,
      mode: "cluster",
    });
    const okRes = await okRoutes(
      makeAudioRequest(new Uint8Array([1, 2, 3, 4]), "audio/webm;codecs=opus", {
        language: "en-US",
      }),
      "user-1",
    );
    expect(okRes?.status).toBe(200);
    expect(await okRes?.json()).toEqual({ text: "Fix the invoice export button" });
    expect(captured).toEqual({
      url: "http://voice.internal:8000/v1/audio/transcriptions",
      auth: "Bearer secret-token",
      model: "nvidia/parakeet-tdt-0.6b-v3",
      language: "en",
    });

    const releases: Array<() => void> = [];
    let started = 0;
    const firstEntered = Promise.withResolvers<void>();
    const queuedRoutes = createVoiceRoutes({
      config: {
        url: "http://voice.internal:8000/v1/audio/transcriptions",
        model: "whisper-1",
        mode: "cluster",
      },
      maxConcurrent: 1,
      maxQueued: 1,
      fetcher: async () => {
        const idx = ++started;
        if (idx === 1) firstEntered.resolve();
        await new Promise<void>((r) => releases.push(r));
        return Response.json({ text: `session-${idx}` });
      },
    });
    const first = queuedRoutes(makeAudioRequest(new Uint8Array([1, 2, 3])), "user-1");
    await firstEntered.promise;
    const second = queuedRoutes(makeAudioRequest(new Uint8Array([1, 2, 3])), "user-2");
    await Bun.sleep(10);
    const third = await queuedRoutes(makeAudioRequest(new Uint8Array([1, 2, 3])), "user-3");
    expect(third?.status).toBe(429);
    expect(await third?.json()).toMatchObject({ code: "voice.queue_full" });
    releases.shift()?.();
    expect(await (await first)?.json()).toEqual({ text: "session-1" });
    await Bun.sleep(10);
    releases.shift()?.();
    const secondRes = await second;
    expect(secondRes?.status).toBe(200);
    expect(await secondRes?.json()).toEqual({ text: "session-2" });
  });

  test("duplex audio PCM16 base64 roundtrip preserves normalized samples", () => {
    const samples = [0.25, -0.75, 0.99, -1];
    const pcm = Int16Array.from(samples, (s) => (s < 0 ? s * 0x8000 : s * 0x7fff));
    const decoded = pcm24kBase64ToFloat32(int16ToBase64(pcm));
    expect(decoded.length).toBe(samples.length);
    samples.forEach((val, idx) => {
      expect(Math.abs((decoded[idx] ?? 0) - val)).toBeLessThan(0.01);
    });
  });
});
