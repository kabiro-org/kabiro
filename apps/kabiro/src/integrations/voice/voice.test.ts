import { describe, expect, test } from "bun:test";
import { downsampleTo16kInt16, int16ToBase64, pcm24kBase64ToFloat32 } from "./duplex-audio";
import type { ServerWebSocket } from "bun";
import { createVoiceRoutes, MAX_VOICE_BYTES } from "./routes";
import {
  createVoiceStreamHandler,
  deriveVoiceRealtimeURL,
  VOICE_STREAM_MAX_FRAME_BYTES,
  type VoiceStreamHandler,
  type VoiceStreamSocketData,
} from "./stream";

interface CollectedClient {
  ws: WebSocket;
  messages: Array<Record<string, unknown>>;
  waitFor: (
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMS?: number,
  ) => Promise<Record<string, unknown>>;
  closed: Promise<{ code: number; reason: string }>;
}

function connectClient(url: string): CollectedClient {
  const ws = new WebSocket(url);
  const messages: Array<Record<string, unknown>> = [];
  const listeners: Array<() => void> = [];
  ws.addEventListener("message", (event) => {
    if (typeof event.data === "string") {
      messages.push(JSON.parse(event.data) as Record<string, unknown>);
      for (const listener of listeners.splice(0)) listener();
    }
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.addEventListener("close", (e) => resolve({ code: e.code, reason: e.reason })),
  );
  async function waitFor(predicate: (msg: Record<string, unknown>) => boolean, timeoutMS = 3_000) {
    const existing = messages.find(predicate);
    if (existing) return existing;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(new Error(`Timed out waiting for message. Received: ${JSON.stringify(messages)}`)),
        timeoutMS,
      );
      const check = () => {
        const match = messages.find(predicate);
        if (match) {
          clearTimeout(timer);
          resolve(match);
        } else listeners.push(check);
      };
      listeners.push(check);
    });
  }
  return { ws, messages, waitFor, closed };
}

async function withVoiceProxy(
  opts: {
    mode?: "cluster" | "external";
    model?: string;
    apiKey?: string;
    maxConcurrent?: number;
    socketData?:
      | Partial<VoiceStreamSocketData>
      | ((req: Request) => Partial<VoiceStreamSocketData>);
    onUpgrade?: (req: Request) => void;
    onUpstreamMessage?: (ws: ServerWebSocket<unknown>, msg: Record<string, unknown>) => void;
    onUpstreamClose?: () => void;
  },
  fn: (wsUrl: string, handler: VoiceStreamHandler) => Promise<void>,
) {
  const upstream = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, server) {
      opts.onUpgrade?.(req);
      return server.upgrade(req) ? undefined : new Response("Upgrade failed", { status: 400 });
    },
    websocket: {
      message(ws, raw) {
        opts.onUpstreamMessage?.(ws, JSON.parse(String(raw)) as Record<string, unknown>);
      },
      close() {
        opts.onUpstreamClose?.();
      },
    },
  });
  const handler = createVoiceStreamHandler({
    config: {
      url: `http://127.0.0.1:${upstream.port}/v1/audio/transcriptions`,
      model: opts.model ?? "whisper-1",
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      mode: opts.mode ?? "cluster",
    },
    ...(opts.maxConcurrent ? { maxConcurrent: opts.maxConcurrent } : {}),
  });
  const proxy = Bun.serve<VoiceStreamSocketData>({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, server) {
      const extra = typeof opts.socketData === "function" ? opts.socketData(req) : opts.socketData;
      return server.upgrade(req, {
        data: { kind: "voice-stream", userID: "user-1", ...extra },
      })
        ? undefined
        : new Response("Upgrade failed", { status: 400 });
    },
    websocket: {
      open: (s) => handler.open(s),
      message: (s, m) => handler.message(s, m),
      close: (s) => handler.close(s),
    },
  });
  try {
    await fn(`ws://127.0.0.1:${proxy.port}/api/voice/stream`, handler);
  } finally {
    await proxy.stop(true);
    await upstream.stop(true);
  }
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

describe("voice realtime URL derivation and streaming proxy", () => {
  test.each([
    [
      "cluster HTTP + language",
      {
        url: "http://voice.internal:8000/v1/audio/transcriptions",
        model: "Systran/faster-whisper-small",
        mode: "cluster" as const,
      },
      { language: "de-DE" },
      {
        protocol: "ws:",
        host: "voice.internal:8000",
        pathname: "/v1/realtime",
        model: "Systran/faster-whisper-small",
        language: "de",
      },
    ],
    [
      "external HTTPS without /v1",
      {
        url: "https://stt.example.com/proxy/audio/transcriptions",
        model: "gpt-4o-transcribe",
        mode: "external" as const,
      },
      undefined,
      {
        protocol: "wss:",
        host: "stt.example.com",
        pathname: "/proxy/v1/realtime",
        model: "gpt-4o-transcribe",
        language: null,
      },
    ],
    [
      "explicit realtimeURL + invalid language tag",
      {
        url: "https://api.openai.com/v1/audio/transcriptions",
        realtimeURL: "wss://realtime.custom.example/custom/realtime",
        model: "gpt-4o-mini-transcribe",
        mode: "external" as const,
      },
      { language: "not a valid language!" },
      {
        protocol: "wss:",
        host: "realtime.custom.example",
        pathname: "/custom/realtime",
        model: "gpt-4o-mini-transcribe",
        language: null,
      },
    ],
  ])("deriveVoiceRealtimeURL: %s", (_label, config, opts, expected) => {
    const parsed = new URL(deriveVoiceRealtimeURL(config, opts));
    expect({
      protocol: parsed.protocol,
      host: parsed.host,
      pathname: parsed.pathname,
      intent: parsed.searchParams.get("intent"),
      model: parsed.searchParams.get("model"),
      language: parsed.searchParams.get("language"),
    }).toEqual({ ...expected, intent: "transcription" });
  });

  test("proxies OpenAI Realtime delta/completed flow, headers, session.update, and commit -> done", async () => {
    const upstreamReceived: Array<Record<string, unknown>> = [];
    const captured = { url: "", auth: null as string | null, beta: null as string | null };
    await withVoiceProxy(
      {
        mode: "external",
        model: "gpt-4o-transcribe",
        apiKey: "sk-test-secret",
        socketData: { language: "en-US", prompt: "OpenCode Kabiro" },
        onUpgrade(req) {
          captured.url = req.url;
          captured.auth = req.headers.get("authorization");
          captured.beta = req.headers.get("openai-beta");
        },
        onUpstreamMessage(ws, msg) {
          upstreamReceived.push(msg);
          if (msg["type"] === "input_audio_buffer.append") {
            ws.send(JSON.stringify({ type: "input_audio_buffer.speech_started" }));
            ws.send(
              JSON.stringify({
                type: "conversation.item.input_audio_transcription.delta",
                item_id: "item-1",
                delta: "Hello ",
              }),
            );
            ws.send(
              JSON.stringify({
                type: "conversation.item.input_audio_transcription.delta",
                item_id: "item-1",
                delta: "Kabiro",
              }),
            );
          } else if (msg["type"] === "input_audio_buffer.commit") {
            ws.send(JSON.stringify({ type: "input_audio_buffer.speech_stopped" }));
            ws.send(JSON.stringify({ type: "input_audio_buffer.committed" }));
            ws.send(
              JSON.stringify({
                type: "conversation.item.input_audio_transcription.completed",
                item_id: "item-1",
                transcript: "  Hello Kabiro  ",
              }),
            );
          }
        },
      },
      async (url) => {
        const client = connectClient(url);
        await client.waitFor((m) => m["type"] === "ready");
        const pcm = new Uint8Array([1, 2, 3, 4, 5, 6]);
        client.ws.send(pcm);
        await client.waitFor((m) => m["type"] === "speech_started");
        await client.waitFor((m) => m["type"] === "delta" && m["text"] === "Kabiro");
        client.ws.send(JSON.stringify({ type: "commit" }));
        expect(await client.waitFor((m) => m["type"] === "final")).toEqual({
          type: "final",
          itemId: "item-1",
          text: "Hello Kabiro",
        });
        await client.waitFor((m) => m["type"] === "done");
        expect((await client.closed).code).toBe(1000);
        expect(captured.auth).toBe("Bearer sk-test-secret");
        expect(captured.beta).toBe("realtime=v1");
        const parsed = new URL(captured.url);
        expect(parsed.pathname).toBe("/v1/realtime");
        expect(parsed.searchParams.get("intent")).toBe("transcription");
        expect(parsed.searchParams.get("model")).toBe("gpt-4o-transcribe");
        expect(parsed.searchParams.get("language")).toBe("en");
        expect(upstreamReceived).toEqual([
          {
            type: "session.update",
            session: {
              input_audio_format: "pcm16",
              input_audio_transcription: {
                model: "gpt-4o-transcribe",
                language: "en",
                prompt: "OpenCode Kabiro",
              },
              turn_detection: {
                type: "server_vad",
                threshold: 0.5,
                prefix_padding_ms: 300,
                silence_duration_ms: 550,
                create_response: false,
              },
            },
          },
          { type: "input_audio_buffer.append", audio: Buffer.from(pcm).toString("base64") },
          { type: "input_audio_buffer.commit" },
        ]);
      },
    );
  });

  test("handles Speaches empty-commit, empty-audio commit, cancel, concurrency cap, and frame limits", async () => {
    let beta: string | null = "unexpected";
    await withVoiceProxy(
      {
        model: "Systran/faster-whisper-small",
        onUpgrade(req) {
          beta = req.headers.get("openai-beta");
        },
        onUpstreamMessage(ws, msg) {
          if (msg["type"] === "input_audio_buffer.append")
            ws.send(
              JSON.stringify({
                type: "conversation.item.input_audio_transcription.completed",
                item_id: "speaches-1",
                transcript: "Deploy the chart",
              }),
            );
          else if (msg["type"] === "input_audio_buffer.commit")
            ws.send(
              JSON.stringify({
                type: "error",
                error: { code: "input_audio_buffer_commit_empty", message: "buffer too small" },
              }),
            );
        },
      },
      async (url) => {
        const client = connectClient(url);
        await client.waitFor((m) => m["type"] === "ready");
        expect(beta).toBeNull();
        client.ws.send(new Uint8Array([10, 20, 30, 40]));
        expect(await client.waitFor((m) => m["type"] === "final")).toEqual({
          type: "final",
          itemId: "speaches-1",
          text: "Deploy the chart",
        });
        client.ws.send(JSON.stringify({ type: "commit" }));
        await client.waitFor((m) => m["type"] === "done");
        expect(client.messages.some((m) => m["type"] === "error")).toBe(false);
        await client.closed;
      },
    );

    const upstreamTypes: string[] = [];
    await withVoiceProxy(
      {
        onUpstreamMessage(_ws, msg) {
          if (typeof msg["type"] === "string") upstreamTypes.push(msg["type"]);
        },
      },
      async (url) => {
        const emptyCommit = connectClient(url);
        await emptyCommit.waitFor((m) => m["type"] === "ready");
        emptyCommit.ws.send(JSON.stringify({ type: "commit" }));
        await emptyCommit.waitFor((m) => m["type"] === "done");
        await emptyCommit.closed;

        const cancelled = connectClient(url);
        await cancelled.waitFor((m) => m["type"] === "ready");
        cancelled.ws.send(new Uint8Array([1, 2, 3, 4]));
        cancelled.ws.send(JSON.stringify({ type: "cancel" }));
        expect((await cancelled.closed).code).toBe(1000);
        expect(upstreamTypes).not.toContain("input_audio_buffer.commit");
      },
    );

    await withVoiceProxy(
      {
        maxConcurrent: 1,
        onUpstreamMessage(ws, msg) {
          if (msg["type"] === "input_audio_buffer.append")
            ws.send(
              JSON.stringify({
                type: "error",
                error: { code: "invalid_audio", message: "Corrupt PCM payload" },
              }),
            );
        },
      },
      async (url) => {
        const first = connectClient(url);
        await first.waitFor((m) => m["type"] === "ready");

        const second = connectClient(url);
        expect(await second.waitFor((m) => m["type"] === "error")).toMatchObject({
          code: "voice.stream_busy",
        });
        expect((await second.closed).code).toBe(1013);

        first.ws.send(new Uint8Array([9, 8, 7, 6]));
        expect(await first.waitFor((m) => m["type"] === "error")).toEqual({
          type: "error",
          code: "voice.invalid_audio",
          message: "Corrupt PCM payload",
        });
        first.ws.send(JSON.stringify({ type: "cancel" }));
        await first.closed;

        const third = connectClient(url);
        await third.waitFor((m) => m["type"] === "ready");
        third.ws.send(new Uint8Array(VOICE_STREAM_MAX_FRAME_BYTES + 1));
        expect(await third.waitFor((m) => m["type"] === "error")).toMatchObject({
          code: "voice.clip_too_large",
        });
        expect((await third.closed).code).toBe(1009);
      },
    );
  });

  test.each([
    { label: "revokeUser", mode: "revokeUser" as const },
    { label: "sweep", mode: "sweep" as const },
  ])(
    "voice stream handler $label closes upstream WS and releases activeStreams",
    async ({ mode }) => {
      const upstreamClosed = Promise.withResolvers<void>();
      await withVoiceProxy(
        {
          maxConcurrent: 2,
          socketData: (req) => {
            const url = new URL(req.url);
            const sessionID = url.searchParams.get("session");
            return {
              userID: url.searchParams.get("user") ?? "user-1",
              ...(sessionID ? { sessionID } : {}),
            };
          },
          onUpstreamClose: () => upstreamClosed.resolve(),
        },
        async (url, handler) => {
          const revoked = connectClient(`${url}?user=user-revoked&session=sess-revoked`);
          const kept = connectClient(`${url}?user=user-keep&session=sess-keep`);
          await revoked.waitFor((m) => m["type"] === "ready");
          await kept.waitFor((m) => m["type"] === "ready");

          // Both concurrency slots are occupied.
          const busy = connectClient(`${url}?user=user-third&session=sess-third`);
          expect(await busy.waitFor((m) => m["type"] === "error")).toMatchObject({
            code: "voice.stream_busy",
          });
          expect((await busy.closed).code).toBe(1013);

          const swept: VoiceStreamSocketData[] = [];
          if (mode === "revokeUser") {
            handler.revokeUser("user-revoked");
          } else {
            await handler.sweep(async (data) => {
              swept.push(data);
              return data.sessionID === "sess-keep";
            });
            expect(swept).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ userID: "user-revoked", sessionID: "sess-revoked" }),
                expect.objectContaining({ userID: "user-keep", sessionID: "sess-keep" }),
              ]),
            );
          }

          expect(await revoked.closed).toEqual({ code: 1008, reason: "Session access revoked" });
          await upstreamClosed.promise;

          // Released slot allows a new stream while the kept user remains connected.
          const replacement = connectClient(`${url}?user=user-new&session=sess-new`);
          await replacement.waitFor((m) => m["type"] === "ready");
          expect(kept.ws.readyState).toBe(WebSocket.OPEN);

          kept.ws.send(JSON.stringify({ type: "cancel" }));
          replacement.ws.send(JSON.stringify({ type: "cancel" }));
          await Promise.all([kept.closed, replacement.closed]);
        },
      );
    },
  );
});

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
      streaming: false,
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
      streaming: true,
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

  test.each([
    { sampleRate: 48_000, samples: [0.3, 0.6, 0.9, -0.5, -0.5, -0.5], expected: [0.6, -0.5] },
    { sampleRate: 16_000, samples: [0.25, -0.75, 1.5, -1.5], expected: [0.25, -0.75, 1, -1] },
  ])(
    "duplex audio downsamples $sampleRate Hz PCM cleanly with base64 roundtrip",
    ({ sampleRate, samples, expected }) => {
      const pcm = downsampleTo16kInt16(new Float32Array(samples), sampleRate);
      expect(pcm.length).toBe(expected.length);
      const decoded = pcm24kBase64ToFloat32(int16ToBase64(pcm));
      expect(decoded.length).toBe(expected.length);
      expected.forEach((val, idx) => {
        expect(Math.abs((decoded[idx] ?? 0) - val)).toBeLessThan(0.01);
      });
    },
  );
});
