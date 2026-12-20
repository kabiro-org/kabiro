import { describe, expect, test } from "bun:test";
import { createVoiceRoutes, MAX_VOICE_BYTES } from "./routes";

const voiceRecorderPath = new URL("./voice-recorder.ts", import.meta.url).pathname;

async function runBrowserCondition(script: string) {
  const child = Bun.spawn(
    [process.execPath, "--conditions=browser", "--no-env-file", "-e", script],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
}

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
    const boundedRoutes = createVoiceRoutes({
      config: {
        url: "http://voice.internal:8000/v1/audio/transcriptions",
        model: "whisper-1",
        mode: "cluster",
      },
      maxConcurrent: 1,
      fetcher: async () => {
        const idx = ++started;
        if (idx === 1) firstEntered.resolve();
        await new Promise<void>((r) => releases.push(r));
        return Response.json({ text: `session-${idx}` });
      },
    });
    const first = boundedRoutes(makeAudioRequest(new Uint8Array([1, 2, 3])), "user-1");
    await firstEntered.promise;
    const rejected = await boundedRoutes(makeAudioRequest(new Uint8Array([1, 2, 3])), "user-2");
    expect(rejected?.status).toBe(429);
    expect(await rejected?.json()).toMatchObject({ code: "voice.queue_full" });
    releases.shift()?.();
    expect(await (await first)?.json()).toEqual({ text: "session-1" });
    const next = boundedRoutes(makeAudioRequest(new Uint8Array([1, 2, 3])), "user-3");
    await Bun.sleep(10);
    releases.shift()?.();
    const nextRes = await next;
    expect(nextRes?.status).toBe(200);
    expect(await nextRes?.json()).toEqual({ text: "session-2" });
  });
});

describe("voice waveform level meter", () => {
  test.each([
    {
      label: "streams live 4-bar levels and cleans up on cancel",
      reducedMotion: false,
      mode: "cancel",
    },
    {
      label: "cleans up rAF and AudioContext on stop/upload",
      reducedMotion: false,
      mode: "finish",
    },
    { label: "cleans up rAF and AudioContext on dispose", reducedMotion: false, mode: "dispose" },
    {
      label: "respects prefers-reduced-motion without creating AudioContext",
      reducedMotion: true,
      mode: "cancel",
    },
  ])("$label", async ({ reducedMotion, mode }) => {
    await runBrowserCondition(`
      import assert from "node:assert/strict";
      import { createRoot, flush } from "solid-js";
      import { useVoiceDictation } from ${JSON.stringify(voiceRecorderPath)};

      const frames = new Map();
      const cancelledFrames = [];
      let nextFrame = 1;
      let audioContextsCreated = 0;
      let audioContextsClosed = 0;
      let tracksStopped = 0;
      let fftSize = 0;
      const sampleBins = new Uint8Array(32);
      sampleBins[2] = 0;
      sampleBins[5] = 90;
      sampleBins[9] = 180;
      sampleBins[13] = 255;

      class MockMediaRecorder {
        state = "inactive";
        mimeType = "audio/webm";
        ondataavailable = null;
        onstop = null;
        static isTypeSupported = () => true;
        start() {
          this.state = "recording";
        }
        stop() {
          if (this.state === "inactive") return;
          this.state = "inactive";
          this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3])], { type: "audio/webm" }) });
          this.onstop?.();
        }
      }

      class MockAudioContext {
        constructor() { audioContextsCreated += 1; }
        createAnalyser() {
          return {
            frequencyBinCount: 32,
            set fftSize(v) { fftSize = v; },
            getByteFrequencyData(target) { target.set(sampleBins); },
          };
        }
        createMediaStreamSource() { return { connect() {} }; }
        close() {
          audioContextsClosed += 1;
          return Promise.resolve();
        }
      }

      globalThis.window = {
        addEventListener() {},
        removeEventListener() {},
        matchMedia: () => ({ matches: ${JSON.stringify(reducedMotion)} }),
      };
      globalThis.navigator = {
        language: "en-US",
        mediaDevices: {
          getUserMedia: () => Promise.resolve({
            getTracks: () => [{ stop() { tracksStopped += 1; } }],
          }),
        },
      };
      globalThis.MediaRecorder = MockMediaRecorder;
      globalThis.AudioContext = MockAudioContext;
      globalThis.requestAnimationFrame = (cb) => {
        const id = nextFrame++;
        frames.set(id, cb);
        return id;
      };
      globalThis.cancelAnimationFrame = (id) => {
        cancelledFrames.push(id);
        frames.delete(id);
      };
      globalThis.fetch = (url) => {
        if (String(url).includes("/status")) {
          return Promise.resolve(Response.json({
            available: true,
            mode: "cluster",
            maxBytes: ${MAX_VOICE_BYTES},
            maxSeconds: 180,
          }));
        }
        return Promise.resolve(Response.json({ text: "hello world" }));
      };

      let dispose;
      const transcripts = [];
      const voice = createRoot((end) => {
        dispose = end;
        return useVoiceDictation({
          disabled: () => false,
          contextHint: () => undefined,
          onTranscript: (text) => transcripts.push(text),
        });
      });
      flush();
      await Bun.sleep(10);
      flush();

      assert.deepEqual(voice.levels(), [0.25, 0.45, 0.35, 0.25]);
      voice.start();
      await Bun.sleep(10);
      flush();
      assert.equal(voice.phase(), "recording");

      if (${JSON.stringify(reducedMotion)}) {
        assert.equal(audioContextsCreated, 0);
        assert.equal(frames.size, 0);
        assert.deepEqual(voice.levels(), [0.25, 0.45, 0.35, 0.25]);
      } else {
        assert.equal(audioContextsCreated, 1);
        assert.equal(fftSize, 64);
        const [firstID, firstCb] = [...frames.entries()][0];
        frames.delete(firstID);
        firstCb(16);
        flush();
        assert.deepEqual(voice.levels(), [0.2, 0.5, 1, 1]);
        assert.equal(frames.size, 1);
      }

      if (${JSON.stringify(mode)} === "cancel") {
        voice.cancel();
        flush();
        assert.equal(voice.phase(), "idle");
        dispose();
      } else if (${JSON.stringify(mode)} === "finish") {
        voice.finish();
        await Bun.sleep(10);
        flush();
        assert.equal(voice.phase(), "idle");
        assert.deepEqual(transcripts, ["hello world"]);
        dispose();
      } else {
        dispose();
        flush();
      }

      assert.equal(tracksStopped, 1);
      assert.deepEqual(voice.levels(), [0.25, 0.45, 0.35, 0.25]);
      if (!${JSON.stringify(reducedMotion)}) {
        assert.equal(audioContextsClosed, 1);
        assert.ok(cancelledFrames.length > 0);
        assert.equal(frames.size, 0);
      }
    `);
  });
});
