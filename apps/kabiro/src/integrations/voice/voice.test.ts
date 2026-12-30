import { describe, expect, test } from "bun:test";
import { createVoiceRoutes, MAX_VOICE_BYTES, MAX_VOICE_SECONDS } from "./routes";
import { encodeWav16k } from "./voice-recorder";

const voiceInputPath = new URL("./voice-recorder.ts", import.meta.url).pathname;

async function runBrowserCondition(script: string) {
  const child = Bun.spawn(
    [process.execPath, "--conditions=browser", "--no-env-file", "-e", script],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
}

async function makeWavBytes(samples = 160, rate = 16_000): Promise<Uint8Array<ArrayBuffer>> {
  const pcm = new Float32Array(samples);
  for (let i = 0; i < samples; i++) pcm[i] = Math.sin(i * 0.1) * 0.25;
  return new Uint8Array(await encodeWav16k([pcm], rate).arrayBuffer());
}

function makeWavRequest(bytes: Uint8Array<ArrayBuffer>, type = "audio/wav") {
  return new Request("https://kabiro.example/api/voice/transcribe", {
    method: "POST",
    headers: { "content-type": type },
    body: bytes,
  });
}

describe("voice WAV encoder", () => {
  test("encodes 48 kHz mono PCM to a valid 16 kHz mono 16-bit RIFF WAV", async () => {
    const chunkA = new Float32Array(4800).fill(0.5);
    const chunkB = new Float32Array(4800).fill(-0.5);
    const blob = encodeWav16k([chunkA, chunkB], 48_000);
    expect(blob.type).toBe("audio/wav");
    const view = new DataView(await blob.arrayBuffer());
    const tag = (off: number) =>
      String.fromCharCode(
        view.getUint8(off),
        view.getUint8(off + 1),
        view.getUint8(off + 2),
        view.getUint8(off + 3),
      );
    expect([tag(0), tag(8), tag(12), tag(36)]).toEqual(["RIFF", "WAVE", "fmt ", "data"]);
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(view.getUint32(40, true)).toBe(3200 * 2);
    expect(blob.size).toBe(44 + 3200 * 2);
  });
});

describe("voice HTTP routes", () => {
  test.each(["valid", "invalid"] as const)(
    "stalled %s upload holds capacity before body allocation",
    async (kind) => {
      const entered = Promise.withResolvers<void>();
      let body!: ReadableStreamDefaultController<Uint8Array>;
      const route = createVoiceRoutes({
        url: "http://voice.test/v1/audio/transcriptions",
        maxConcurrent: 1,
        fetcher: async () => Response.json({ text: "ok" }),
      });
      const bytes = await makeWavBytes();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          body = controller;
        },
      });
      const getReader = stream.getReader.bind(stream);
      stream.getReader = ((...args: Parameters<typeof getReader>) => {
        entered.resolve();
        return getReader(...args);
      }) as typeof stream.getReader;
      const first = new Request("https://kabiro.example/api/voice/transcribe", {
        method: "POST",
        headers: { "content-type": "audio/wav" },
        body: stream,
      });
      const pending = route(first, "u1");
      await entered.promise;
      const second = makeWavRequest(bytes);
      try {
        expect((await route(second, "u2"))?.status).toBe(429);
        expect(second.bodyUsed).toBe(false);
      } finally {
        body.enqueue(kind === "invalid" ? new Uint8Array([1, 2, 3]) : bytes);
        body.close();
        await pending;
      }
      expect((await route(makeWavRequest(bytes), "u2"))?.status).toBe(200);
    },
  );

  test("validates status, WAV header/bounds, Parakeet multipart forwarding, and concurrency limit", async () => {
    const off = createVoiceRoutes({ url: undefined });
    expect(
      await (await off(new Request("https://kabiro.example/api/voice/status"), "u1"))?.json(),
    ).toEqual({
      available: false,
      maxBytes: MAX_VOICE_BYTES,
      maxSeconds: MAX_VOICE_SECONDS,
    });
    const wav = await makeWavBytes();
    expect((await off(makeWavRequest(wav), "u1"))?.status).toBe(503);

    const url = "http://voice.internal:8000/v1/audio/transcriptions";
    const val = createVoiceRoutes({
      url,
      fetcher: async () => Response.json({ text: "no" }),
    });
    const badSampleRate = new Uint8Array(wav);
    new DataView(badSampleRate.buffer).setUint32(24, 1, true);
    const badChannels = new Uint8Array(wav);
    new DataView(badChannels.buffer).setUint16(22, 2, true);
    const overDuration = new Uint8Array(44 + 181 * 16_000 * 2);
    overDuration.set(wav.subarray(0, 44));
    new DataView(overDuration.buffer).setUint32(40, 181 * 16_000 * 2, true);
    for (const [req, status, code] of [
      [makeWavRequest(new Uint8Array([])), 400, "voice.invalid_audio"],
      [makeWavRequest(wav, "audio/webm"), 415, "voice.invalid_audio"],
      [makeWavRequest(new Uint8Array(64).fill(7), "audio/wav"), 415, "voice.invalid_audio"],
      [makeWavRequest(badSampleRate), 415, "voice.invalid_audio"],
      [makeWavRequest(badChannels), 415, "voice.invalid_audio"],
      [makeWavRequest(overDuration), 413, "voice.clip_too_large"],
      [makeWavRequest(new Uint8Array(MAX_VOICE_BYTES + 1)), 413, "voice.clip_too_large"],
    ] as const) {
      const r = await val(req, "u1");
      expect([r?.status, (await r?.json())?.code]).toEqual([status, code]);
    }

    let captured: unknown;
    const ok = createVoiceRoutes({
      url,
      fetcher: async (u, init) => {
        const f = init?.body as FormData;
        const file = f.get("file") as File;
        captured = [
          String(u),
          new Headers(init?.headers).get("authorization"),
          file.name,
          file.size,
          f.get("response_format"),
          f.get("language"),
          f.get("prompt"),
        ];
        return Response.json({ text: "  Hallo Welt.  " });
      },
    });
    const okRes = await ok(makeWavRequest(wav), "u1");
    expect([okRes?.status, await okRes?.json(), captured]).toEqual([
      200,
      { text: "Hallo Welt." },
      [url, null, "dictation.wav", wav.byteLength, "json", null, null],
    ]);

    const releases: Array<() => void> = [];
    const entered = Promise.withResolvers<void>();
    const bounded = createVoiceRoutes({
      url,
      maxConcurrent: 1,
      fetcher: async () => {
        entered.resolve();
        await new Promise<void>((r) => releases.push(r));
        return Response.json({ text: `s-${releases.length}` });
      },
    });
    const p1 = bounded(makeWavRequest(wav), "u1");
    await entered.promise;
    expect((await bounded(makeWavRequest(wav), "u2"))?.status).toBe(429);
    releases.shift()?.();
    expect((await p1)?.status).toBe(200);
  });
});

const MOCK_AUDIO_HELPER = `
  let closedContexts = 0;
  let audioProc = null;
  function emitPcm(samples) {
    audioProc?.onaudioprocess?.({ inputBuffer: { getChannelData: () => samples } });
  }
  class FakeAudioContext {
    sampleRate = 16000;
    state = "running";
    destination = {};
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    createAnalyser() { return { fftSize: 256, smoothingTimeConstant: 0.7, getByteTimeDomainData(b) { b.fill(128); } }; }
    createScriptProcessor() { audioProc = { onaudioprocess: null, connect() {}, disconnect() {} }; return audioProc; }
    async close() { closedContexts++; }
  }
`;

describe("voice dictation lifecycle", () => {
  test.each(["cancel", "finish"] as const)(
    "same-turn start/%s does not leave subscribers active",
    async (stop) => {
      await runBrowserCondition(`
        import assert from "node:assert/strict";
        import { createRoot, flush } from "solid-js";
        import { useVoiceDictation } from ${JSON.stringify(voiceInputPath)};
        ${MOCK_AUDIO_HELPER}
        const permission = Promise.withResolvers(); let dispose, stopped = 0; const states = [];
        globalThis.window = { AudioContext: FakeAudioContext, addEventListener() {}, removeEventListener() {} };
        globalThis.navigator = { mediaDevices: { getUserMedia: () => permission.promise } };
        globalThis.fetch = () => Promise.resolve(Response.json({ available: true }));
        const voice = createRoot(end => { dispose = end; return useVoiceDictation({ disabled: () => false, onTranscript() {}, onStateChange: value => states.push(value) }); });
        flush(); await Bun.sleep(0); flush(); voice.start(); voice[${JSON.stringify(stop)}](); flush();
        assert.equal(voice.phase(), "idle"); assert.notEqual(states.at(-1), true);
        permission.resolve({ getTracks: () => [{ stop() { stopped++; } }] }); await Bun.sleep(0); flush(); assert.equal(stopped, 1); dispose();
      `);
    },
  );

  test.each(["resolve", "reject"] as const)(
    "stale permission %s cannot reset a replacement recording",
    async (outcome) => {
      await runBrowserCondition(`
        import assert from "node:assert/strict";
        import { createRoot, flush } from "solid-js";
        import { useVoiceDictation } from ${JSON.stringify(voiceInputPath)};
        ${MOCK_AUDIO_HELPER}
        const gates = [Promise.withResolvers(), Promise.withResolvers()]; let requests = 0, stopped = 0, dispose;
        globalThis.window = { AudioContext: FakeAudioContext, addEventListener() {}, removeEventListener() {} };
        globalThis.navigator = { mediaDevices: { getUserMedia: () => gates[requests++].promise } };
        globalThis.fetch = () => Promise.resolve(Response.json({ available: true }));
        const voice = createRoot(end => { dispose = end; return useVoiceDictation({ disabled: () => false, onTranscript() {} }); });
        flush(); await Bun.sleep(0); flush(); voice.start(); flush(); voice.cancel(); flush(); voice.start(); flush();
        gates[1].resolve({ getTracks: () => [{ stop() { stopped++; } }] }); await Bun.sleep(0); flush();
        assert.equal(voice.phase(), "recording");
        if (${JSON.stringify(outcome)} === "resolve") gates[0].resolve({ getTracks: () => [{ stop() { stopped++; } }] });
        else gates[0].reject(new Error("stale denial"));
        await Bun.sleep(0); flush(); assert.equal(voice.phase(), "recording"); assert.equal(voice.notice(), "");
        dispose(); assert.equal(stopped, ${outcome === "resolve" ? 2 : 1});
      `);
    },
  );

  test.each(["cancel", "finish", "dispose"] as const)(
    "mode=%s invalidates pending microphone permission and blocks overlapping starts",
    async (mode) => {
      await runBrowserCondition(`
        import assert from "node:assert/strict";
        import { createRoot, flush } from "solid-js";
        import { useVoiceDictation } from ${JSON.stringify(voiceInputPath)};
        ${MOCK_AUDIO_HELPER}
        let tracks = 0, starts = 0;
        const permission = Promise.withResolvers();
        globalThis.window = { AudioContext: FakeAudioContext, addEventListener() {}, removeEventListener() {} };
        globalThis.navigator = { mediaDevices: { getUserMedia() { starts++; return permission.promise; } } };
        globalThis.fetch = () => Promise.resolve(Response.json({ available: true }));
        let dispose; const transcripts = [];
        const voice = createRoot((end) => { dispose = end; return useVoiceDictation({ disabled: () => false, onTranscript: (t) => transcripts.push(t) }); });
        flush(); await Bun.sleep(0); flush();
        voice.start(); voice.start(); flush();
        assert.equal(starts, 1);
        assert.equal(voice.phase(), "starting");
        if (${JSON.stringify(mode)} === "dispose") dispose(); else voice[${JSON.stringify(mode)}]();
        flush();
        permission.resolve({ getTracks: () => [{ stop() { tracks++; } }] });
        await Bun.sleep(0); flush();
        assert.equal(tracks, 1);
        assert.deepEqual(transcripts, []);
        if (${JSON.stringify(mode)} !== "dispose") { assert.equal(voice.phase(), "idle"); dispose(); }
      `);
    },
  );

  test.each(["cancel", "dispose"] as const)(
    "%s aborts transcription and ignores late results",
    async (mode) => {
      await runBrowserCondition(`
        import assert from "node:assert/strict";
        import { createRoot, flush } from "solid-js";
        import { useVoiceDictation } from ${JSON.stringify(voiceInputPath)};
        ${MOCK_AUDIO_HELPER}
        const response = Promise.withResolvers(); let signal, dispose;
        globalThis.window = { AudioContext: FakeAudioContext, addEventListener() {}, removeEventListener() {} };
        globalThis.navigator = { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } };
        globalThis.fetch = (u, init) => String(u).includes("/status") ? Promise.resolve(Response.json({ available: true })) : (signal = init.signal, response.promise);
        const transcripts = [], states = [];
        const voice = createRoot((end) => { dispose = end; return useVoiceDictation({ disabled: () => false, onTranscript: (t) => transcripts.push(t), onStateChange: (s) => states.push(s) }); });
        flush(); await Bun.sleep(0); flush(); voice.start(); await Bun.sleep(0); flush();
        emitPcm(new Float32Array(4096).fill(0.2));
        voice.finish(); flush();
        assert.equal(voice.phase(), "transcribing");
        if (${JSON.stringify(mode)} === "dispose") dispose(); else voice.cancel();
        flush(); const stateCount = states.length;
        assert.equal(signal.aborted, true);
        response.resolve(Response.json({ text: "late transcript" })); await Bun.sleep(0); flush();
        assert.deepEqual(transcripts, []); assert.equal(states.length, stateCount);
        if (${JSON.stringify(mode)} !== "dispose") dispose();
      `);
    },
  );

  test("pause-triggered chunking streams interim text and merges tail on finish while cleaning up tracks", async () => {
    await runBrowserCondition(`
      import assert from "node:assert/strict";
      import { createRoot, flush } from "solid-js";
      import { useVoiceDictation } from ${JSON.stringify(voiceInputPath)};
      ${MOCK_AUDIO_HELPER}
      let tracks = 0, uploads = 0;
      const replies = ["Erster Satz.", "Zweiter Satz."];
      globalThis.window = { AudioContext: FakeAudioContext, addEventListener() {}, removeEventListener() {} };
      globalThis.navigator = { language: "de-DE", mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() { tracks++; } }] }) } };
      globalThis.fetch = (u, init) => {
        if (String(u).includes("/status")) return Promise.resolve(Response.json({ available: true, maxBytes: ${MAX_VOICE_BYTES}, maxSeconds: 180 }));
        assert.equal(init.headers["content-type"], "audio/wav");
        assert.equal(init.body instanceof Blob, true);
        return Promise.resolve(Response.json({ text: replies[uploads++] ?? "" }));
      };
      let dispose; const transcripts = [], interims = [];
      const voice = createRoot((end) => {
        dispose = end;
        return useVoiceDictation({
          disabled: () => false,
          onTranscript: (t) => transcripts.push(t),
          onInterim: (t) => interims.push(t),
        });
      });
      flush(); await Bun.sleep(0); flush();
      voice.start(); await Bun.sleep(0); flush();
      assert.equal(voice.phase(), "recording");
      // 1.5s speech (24000 samples @ 16kHz) followed by 0.75s silence (12000 samples) -> triggers live chunk flush
      emitPcm(new Float32Array(24000).fill(0.15));
      emitPcm(new Float32Array(12000).fill(0));
      await Bun.sleep(10); flush();
      assert.equal(uploads, 1);
      assert.equal(interims.at(-1), "Erster Satz.");
      // Second phrase (even quieter speech at RMS 0.012) -> flushed on finish()
      emitPcm(new Float32Array(8000).fill(0.012));
      voice.finish();
      await Bun.sleep(10); flush();
      assert.equal(voice.phase(), "idle");
      assert.equal(uploads, 2);
      assert.deepEqual(transcripts, ["Erster Satz. Zweiter Satz."]);
      assert.equal(tracks, 1);
      assert.equal(closedContexts, 1);
      dispose();
    `);
  });

  test("stale AudioContext.resume() cannot stop replacement recording and failed chunks retry on finish", async () => {
    await runBrowserCondition(`
      import assert from "node:assert/strict";
      import { createRoot, flush } from "solid-js";
      import { useVoiceDictation } from ${JSON.stringify(voiceInputPath)};
      const resumes = [Promise.withResolvers(), Promise.withResolvers()];
      const closed = [];
      const tracksStopped = [];
      let ctxIndex = 0, activeProc = null;
      class SuspendedAudioContext {
        id = ctxIndex++;
        sampleRate = 16000;
        state = "suspended";
        destination = {};
        createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
        createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
        createScriptProcessor() { activeProc = { onaudioprocess: null, connect() {}, disconnect() {} }; return activeProc; }
        resume() { return resumes[this.id].promise; }
        async close() { closed.push(this.id); }
      }
      let streamIdx = 0, calls = 0;
      globalThis.window = { AudioContext: SuspendedAudioContext, addEventListener() {}, removeEventListener() {} };
      globalThis.navigator = {
        mediaDevices: {
          getUserMedia: async () => {
            const id = streamIdx++;
            return { getTracks: () => [{ stop() { tracksStopped.push(id); } }] };
          },
        },
      };
      globalThis.fetch = (u) => {
        if (String(u).includes("/status")) return Promise.resolve(Response.json({ available: true }));
        calls++;
        if (calls === 1) return Promise.resolve(Response.json({ error: "busy" }, { status: 429 }));
        return Promise.resolve(Response.json({ text: "Alles gerettet." }));
      };
      let dispose; const transcripts = [], actions = [];
      const voice = createRoot((end) => {
        dispose = end;
        return useVoiceDictation({
          disabled: () => false,
          onTranscript: (t, a) => { transcripts.push(t); actions.push(a); },
        });
      });
      flush(); await Bun.sleep(0); flush();
      voice.start(); await Bun.sleep(0); flush();
      voice.cancel(); flush();
      voice.start(); await Bun.sleep(0); flush();
      resumes[1].resolve(); await Bun.sleep(0); flush();
      assert.equal(voice.phase(), "recording");
      resumes[0].resolve(); await Bun.sleep(0); flush();
      assert.equal(voice.phase(), "recording");
      assert.deepEqual(closed, [0]);
      assert.deepEqual(tracksStopped, [0]);
      // Trigger background chunk under ambient noise (0.015 floor + 0.08 speech + 0.015 pause) that fails (429), then finish("send")
      for (let i = 0; i < 6; i++)
        activeProc.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(2048).fill(0.015) } });
      activeProc.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(24000).fill(0.08) } });
      activeProc.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(12000).fill(0.015) } });
      await Bun.sleep(10); flush();
      assert.equal(calls, 1);
      voice.finish("send"); await Bun.sleep(10); flush();
      assert.equal(calls, 2);
      assert.deepEqual(transcripts, ["Alles gerettet."]);
      assert.deepEqual(actions, ["send"]);
      assert.equal(voice.notice(), "");
      assert.deepEqual(closed, [0, 1]);
      assert.deepEqual(tracksStopped, [0, 1]);
      dispose();
    `);
  });
});
