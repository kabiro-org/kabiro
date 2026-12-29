import { describe, expect, test } from "bun:test";
import { createVoiceRoutes, MAX_VOICE_BYTES } from "./routes";

const voiceInputPath = new URL("./voice-recorder.ts", import.meta.url).pathname;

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

describe("voice dictation lifecycle", () => {
  test.each(["cancel", "finish"] as const)(
    "same-turn start/%s does not leave subscribers active",
    async (stop) => {
      await runBrowserCondition(`
        import assert from "node:assert/strict";
        import { createRoot, flush } from "solid-js";
        import { useVoiceDictation } from ${JSON.stringify(voiceInputPath)};
        const permission = Promise.withResolvers(); let dispose, stopped = 0; const states = [];
        globalThis.MediaRecorder = class { static isTypeSupported = () => true; };
        globalThis.window = { addEventListener() {}, removeEventListener() {} };
        globalThis.navigator = { mediaDevices: { getUserMedia: () => permission.promise } };
        globalThis.fetch = () => Promise.resolve(Response.json({ available: true, mode: "cluster" }));
        const voice = createRoot(end => { dispose = end; return useVoiceDictation({ disabled: () => false, contextHint: () => undefined, onTranscript() {}, onStateChange: value => states.push(value) }); });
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
        const gates = [Promise.withResolvers(), Promise.withResolvers()]; let requests = 0, stopped = 0, dispose;
        globalThis.MediaRecorder = class { state = "inactive"; static isTypeSupported = () => true; start() { this.state = "recording"; } stop() { this.state = "inactive"; this.onstop?.(); } };
        globalThis.window = { addEventListener() {}, removeEventListener() {} };
        globalThis.navigator = { mediaDevices: { getUserMedia: () => gates[requests++].promise } };
        globalThis.fetch = () => Promise.resolve(Response.json({ available: true, mode: "cluster" }));
        const voice = createRoot(end => { dispose = end; return useVoiceDictation({ disabled: () => false, contextHint: () => undefined, onTranscript() {} }); });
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
        let tracks = 0, starts = 0;
        const permission = Promise.withResolvers();
        globalThis.MediaRecorder = class { static isTypeSupported = () => true; start() { throw new Error("must not start"); } };
        globalThis.window = { addEventListener() {}, removeEventListener() {} };
        globalThis.navigator = { mediaDevices: { getUserMedia() { starts++; return permission.promise; } } };
        globalThis.fetch = () => Promise.resolve(Response.json({ available: true, mode: "cluster" }));
        let dispose; const transcripts = [];
        const voice = createRoot((end) => { dispose = end; return useVoiceDictation({ disabled: () => false, contextHint: () => undefined, onTranscript: (t) => transcripts.push(t) }); });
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
      const response = Promise.withResolvers(); let signal, dispose;
      globalThis.MediaRecorder = class {
        state = "inactive"; mimeType = "audio/webm"; static isTypeSupported = () => true;
        start() { this.state = "recording"; }
        stop() { this.state = "inactive"; this.ondataavailable({ data: new Blob(["audio"]) }); this.onstop(); }
      };
      globalThis.window = { addEventListener() {}, removeEventListener() {} };
      globalThis.navigator = { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } };
      globalThis.fetch = (u, init) => String(u).includes("/status") ? Promise.resolve(Response.json({ available: true, mode: "cluster" })) : (signal = init.signal, response.promise);
      const transcripts = [], states = [];
      const voice = createRoot((end) => { dispose = end; return useVoiceDictation({ disabled: () => false, contextHint: () => undefined, onTranscript: (t) => transcripts.push(t), onStateChange: (s) => states.push(s) }); });
      flush(); await Bun.sleep(0); flush(); voice.start(); await Bun.sleep(0); flush(); voice.finish(); flush();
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

  test.each(["cancel", "finish", "dispose"] as const)(
    "mode=%s stops microphone tracks cleanly",
    async (mode) => {
      await runBrowserCondition(`
      import assert from "node:assert/strict";
      import { createRoot, flush } from "solid-js";
      import { useVoiceDictation } from ${JSON.stringify(voiceInputPath)};
      let tracks = 0;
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
      globalThis.window = { addEventListener() {}, removeEventListener() {} };
      globalThis.navigator = { language: "en-US", mediaDevices: { getUserMedia: () => Promise.resolve({ getTracks: () => [{ stop() { tracks++; } }] }) } };
      globalThis.fetch = (u) => Promise.resolve(Response.json(String(u).includes("/status") ? { available: true, mode: "cluster", maxBytes: ${MAX_VOICE_BYTES}, maxSeconds: 180 } : { text: "hello world" }));
      let dispose; const transcripts = [];
      const voice = createRoot((end) => { dispose = end; return useVoiceDictation({ disabled: () => false, contextHint: () => undefined, onTranscript: (t) => transcripts.push(t) }); });
      flush(); await Bun.sleep(10); flush();
      voice.start(); await Bun.sleep(10); flush();
      assert.equal(voice.phase(), "recording");
      if (${JSON.stringify(mode)} === "cancel") { voice.cancel(); flush(); dispose(); }
      else if (${JSON.stringify(mode)} === "finish") { voice.finish(); await Bun.sleep(10); flush(); assert.deepEqual(transcripts, ["hello world"]); dispose(); }
      else { dispose(); flush(); }
      assert.equal(tracks, 1);
    `);
    },
  );
});
