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

function makeAudio(
  bytes: Uint8Array<ArrayBuffer>,
  type = "audio/webm;codecs=opus",
  extra?: Record<string, string>,
  name = "clip.webm",
) {
  const form = new FormData();
  form.append("file", new File([bytes], name, { type }), name);
  if (extra) for (const [k, v] of Object.entries(extra)) form.append(k, v);
  return new Request("https://kabiro.example/api/voice/transcribe", { method: "POST", body: form });
}

describe("voice HTTP routes", () => {
  test("validates status, audio bounds/types, multipart forwarding, and concurrency limit", async () => {
    const off = createVoiceRoutes({ config: undefined });
    expect(
      await (await off(new Request("https://kabiro.example/api/voice/status"), "u1"))?.json(),
    ).toEqual({
      available: false,
      mode: "none",
      maxBytes: MAX_VOICE_BYTES,
      maxSeconds: 180,
    });
    expect((await off(makeAudio(new Uint8Array([1, 2])), "u1"))?.status).toBe(503);

    const cfg = {
      url: "http://voice.internal:8000/v1/audio/transcriptions",
      model: "whisper-1",
      apiKey: "tok",
      mode: "cluster" as const,
    };
    const val = createVoiceRoutes({
      config: cfg,
      fetcher: async () => Response.json({ text: "no" }),
    });
    for (const [req, status, code] of [
      [makeAudio(new Uint8Array([])), 400, "voice.invalid_audio"],
      [
        makeAudio(new Uint8Array([1]), "text/plain", undefined, "n.txt"),
        415,
        "voice.invalid_audio",
      ],
      [makeAudio(new Uint8Array(MAX_VOICE_BYTES + 1)), 413, "voice.clip_too_large"],
    ] as const) {
      const r = await val(req, "u1");
      expect([r?.status, (await r?.json())?.code]).toEqual([status, code]);
    }

    let captured: unknown;
    const ok = createVoiceRoutes({
      config: cfg,
      fetcher: async (u, init) => {
        const f = init?.body as FormData;
        captured = [
          String(u),
          new Headers(init?.headers).get("authorization"),
          f.get("model"),
          f.get("language"),
        ];
        return Response.json({ text: "  Fix export  " });
      },
    });
    const okRes = await ok(
      makeAudio(new Uint8Array([1, 2, 3]), "audio/webm", { language: "en-US" }),
      "u1",
    );
    expect([okRes?.status, await okRes?.json(), captured]).toEqual([
      200,
      { text: "Fix export" },
      [cfg.url, "Bearer tok", "whisper-1", "en"],
    ]);

    const releases: Array<() => void> = [];
    const entered = Promise.withResolvers<void>();
    const bounded = createVoiceRoutes({
      config: cfg,
      maxConcurrent: 1,
      fetcher: async () => {
        entered.resolve();
        await new Promise<void>((r) => releases.push(r));
        return Response.json({ text: `s-${releases.length}` });
      },
    });
    const p1 = bounded(makeAudio(new Uint8Array([1, 2])), "u1");
    await entered.promise;
    expect((await bounded(makeAudio(new Uint8Array([1, 2])), "u2"))?.status).toBe(429);
    releases.shift()?.();
    expect((await p1)?.status).toBe(200);
  });
});

describe("voice waveform level meter", () => {
  test.each([
    [false, "cancel"],
    [false, "finish"],
    [false, "dispose"],
    [true, "cancel"],
  ] as const)(
    "reducedMotion=%s mode=%s cleans up AudioContext & rAF",
    async (reducedMotion, mode) => {
      await runBrowserCondition(`
      import assert from "node:assert/strict";
      import { createRoot, flush } from "solid-js";
      import { useVoiceDictation } from ${JSON.stringify(voiceRecorderPath)};
      const frames = new Map(); const cancelled = []; const bins = new Uint8Array(32);
      bins[2] = 0; bins[5] = 90; bins[9] = 180; bins[13] = 255;
      let nextFrame = 1, created = 0, closed = 0, tracks = 0;
      globalThis.MediaRecorder = class {
        state = "inactive"; mimeType = "audio/webm";
        static isTypeSupported = () => true;
        start() { this.state = "recording"; }
        stop() {
          if (this.state === "inactive") return;
          this.state = "inactive";
          this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2])], { type: "audio/webm" }) });
          this.onstop?.();
        }
      };
      globalThis.AudioContext = class {
        constructor() { created++; }
        createAnalyser() { return { frequencyBinCount: 32, fftSize: 64, getByteFrequencyData: (t) => t.set(bins) }; }
        createMediaStreamSource() { return { connect() {} }; }
        close() { closed++; return Promise.resolve(); }
      };
      globalThis.window = { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: ${reducedMotion} }) };
      globalThis.navigator = { language: "en-US", mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() { tracks++; } }] }) } };
      globalThis.requestAnimationFrame = (cb) => { const id = nextFrame++; frames.set(id, cb); return id; };
      globalThis.cancelAnimationFrame = (id) => { cancelled.push(id); frames.delete(id); };
      globalThis.fetch = (u) => Promise.resolve(Response.json(String(u).includes("/status") ? { available: true, mode: "cluster", maxBytes: ${MAX_VOICE_BYTES}, maxSeconds: 180 } : { text: "hello world" }));
      let dispose; const transcripts = [];
      const voice = createRoot((end) => { dispose = end; return useVoiceDictation({ disabled: () => false, contextHint: () => undefined, onTranscript: (t) => transcripts.push(t) }); });
      flush(); await Bun.sleep(10); flush();
      voice.start(); await Bun.sleep(10); flush();
      assert.equal(voice.phase(), "recording");
      if (${reducedMotion}) assert.equal(created, 0);
      else {
        const [id, cb] = [...frames.entries()][0]; frames.delete(id); cb(16); flush();
        assert.deepEqual(voice.levels(), [0.2, 0.5, 1, 1]);
      }
      if (${JSON.stringify(mode)} === "cancel") { voice.cancel(); flush(); dispose(); }
      else if (${JSON.stringify(mode)} === "finish") { voice.finish(); await Bun.sleep(10); flush(); assert.deepEqual(transcripts, ["hello world"]); dispose(); }
      else { dispose(); flush(); }
      assert.equal(tracks, 1);
      if (!${reducedMotion}) { assert.equal(closed, 1); assert.ok(cancelled.length > 0); assert.equal(frames.size, 0); }
    `);
    },
  );
});
