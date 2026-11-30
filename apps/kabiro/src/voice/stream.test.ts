import { describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import {
  createVoiceStreamHandler,
  deriveVoiceRealtimeURL,
  VOICE_STREAM_MAX_FRAME_BYTES,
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

  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.addEventListener("close", (event) => {
      resolve({ code: event.code, reason: event.reason });
    });
  });

  async function waitFor(
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMS = 3_000,
  ): Promise<Record<string, unknown>> {
    const existing = messages.find(predicate);
    if (existing) return existing;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for message. Received: ${JSON.stringify(messages)}`));
      }, timeoutMS);
      const check = () => {
        const match = messages.find(predicate);
        if (match) {
          clearTimeout(timer);
          resolve(match);
        } else {
          listeners.push(check);
        }
      };
      listeners.push(check);
    });
  }

  return { ws, messages, waitFor, closed };
}

describe("deriveVoiceRealtimeURL", () => {
  test("derives ws/wss /v1/realtime URL from HTTP transcription URL and attaches query params", () => {
    const derived = deriveVoiceRealtimeURL(
      {
        url: "http://voice.internal:8000/v1/audio/transcriptions",
        model: "Systran/faster-whisper-small",
        mode: "cluster",
      },
      { language: "de-DE" },
    );
    const parsed = new URL(derived);
    expect(parsed.protocol).toBe("ws:");
    expect(parsed.host).toBe("voice.internal:8000");
    expect(parsed.pathname).toBe("/v1/realtime");
    expect(parsed.searchParams.get("intent")).toBe("transcription");
    expect(parsed.searchParams.get("model")).toBe("Systran/faster-whisper-small");
    expect(parsed.searchParams.get("language")).toBe("de");
  });

  test("handles https and trailing /audio/transcriptions without /v1", () => {
    const derived = deriveVoiceRealtimeURL({
      url: "https://stt.example.com/proxy/audio/transcriptions",
      model: "gpt-4o-transcribe",
      mode: "external",
    });
    const parsed = new URL(derived);
    expect(parsed.protocol).toBe("wss:");
    expect(parsed.pathname).toBe("/proxy/v1/realtime");
    expect(parsed.searchParams.get("intent")).toBe("transcription");
    expect(parsed.searchParams.get("model")).toBe("gpt-4o-transcribe");
    expect(parsed.searchParams.has("language")).toBe(false);
  });

  test("uses explicit realtimeURL when configured and ignores invalid language tags", () => {
    const derived = deriveVoiceRealtimeURL(
      {
        url: "https://api.openai.com/v1/audio/transcriptions",
        realtimeURL: "wss://realtime.custom.example/custom/realtime",
        model: "gpt-4o-mini-transcribe",
        mode: "external",
      },
      { language: "not a valid language!" },
    );
    const parsed = new URL(derived);
    expect(parsed.origin).toBe("wss://realtime.custom.example");
    expect(parsed.pathname).toBe("/custom/realtime");
    expect(parsed.searchParams.get("intent")).toBe("transcription");
    expect(parsed.searchParams.get("model")).toBe("gpt-4o-mini-transcribe");
    expect(parsed.searchParams.has("language")).toBe(false);
  });
});

describe("createVoiceStreamHandler", () => {
  test("proxies OpenAI Realtime delta + completed flow, headers, session.update, and commit -> done", async () => {
    const upstreamReceived: Array<Record<string, unknown>> = [];
    const captured: {
      url: string;
      auth: string | null;
      beta: string | null;
    } = {
      url: "",
      auth: null,
      beta: null,
    };

    const upstreamServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request, server) {
        captured.url = request.url;
        captured.auth = request.headers.get("authorization");
        captured.beta = request.headers.get("openai-beta");
        if (server.upgrade(request)) return undefined;
        return new Response("Upgrade failed", { status: 400 });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as Record<string, unknown>;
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
                delta: "Factory",
              }),
            );
          } else if (msg["type"] === "input_audio_buffer.commit") {
            ws.send(JSON.stringify({ type: "input_audio_buffer.speech_stopped" }));
            ws.send(JSON.stringify({ type: "input_audio_buffer.committed" }));
            ws.send(
              JSON.stringify({
                type: "conversation.item.input_audio_transcription.completed",
                item_id: "item-1",
                transcript: "  Hello Factory  ",
              }),
            );
          }
        },
      },
    });

    const handler = createVoiceStreamHandler({
      config: {
        url: `http://127.0.0.1:${upstreamServer.port}/v1/audio/transcriptions`,
        model: "gpt-4o-transcribe",
        apiKey: "sk-test-secret",
        mode: "external",
      },
    });

    const proxyServer = Bun.serve<VoiceStreamSocketData>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request, server) {
        if (
          server.upgrade(request, {
            data: {
              kind: "voice-stream",
              userID: "user-1",
              language: "en-US",
              prompt: "OpenCode Factory",
            },
          })
        ) {
          return undefined;
        }
        return new Response("Upgrade failed", { status: 400 });
      },
      websocket: {
        open: (socket: ServerWebSocket<VoiceStreamSocketData>) => handler.open(socket),
        message: (socket: ServerWebSocket<VoiceStreamSocketData>, msg) =>
          handler.message(socket, msg),
        close: (socket: ServerWebSocket<VoiceStreamSocketData>) => handler.close(socket),
      },
    });

    try {
      const client = connectClient(`ws://127.0.0.1:${proxyServer.port}/api/voice/stream`);
      await client.waitFor((m) => m["type"] === "ready");

      const pcm = new Uint8Array([1, 2, 3, 4, 5, 6]);
      client.ws.send(pcm);

      await client.waitFor((m) => m["type"] === "speech_started");
      await client.waitFor((m) => m["type"] === "delta" && m["text"] === "Factory");

      client.ws.send(JSON.stringify({ type: "commit" }));

      const finalMsg = await client.waitFor((m) => m["type"] === "final");
      expect(finalMsg).toEqual({ type: "final", itemId: "item-1", text: "Hello Factory" });
      await client.waitFor((m) => m["type"] === "done");
      const closeInfo = await client.closed;
      expect(closeInfo.code).toBe(1000);

      expect(captured.auth).toBe("Bearer sk-test-secret");
      expect(captured.beta).toBe("realtime=v1");
      const parsedUpstream = new URL(captured.url);
      expect(parsedUpstream.pathname).toBe("/v1/realtime");
      expect(parsedUpstream.searchParams.get("intent")).toBe("transcription");
      expect(parsedUpstream.searchParams.get("model")).toBe("gpt-4o-transcribe");
      expect(parsedUpstream.searchParams.get("language")).toBe("en");

      expect(upstreamReceived[0]).toEqual({
        type: "session.update",
        session: {
          input_audio_format: "pcm16",
          input_audio_transcription: {
            model: "gpt-4o-transcribe",
            language: "en",
            prompt: "OpenCode Factory",
          },
          turn_detection: {
            type: "server_vad",
            threshold: 0.5,
            prefix_padding_ms: 300,
            silence_duration_ms: 550,
            create_response: false,
          },
        },
      });
      expect(upstreamReceived[1]).toEqual({
        type: "input_audio_buffer.append",
        audio: Buffer.from(pcm).toString("base64"),
      });
      expect(upstreamReceived[2]).toEqual({ type: "input_audio_buffer.commit" });
    } finally {
      await proxyServer.stop(true);
      await upstreamServer.stop(true);
    }
  });

  test("handles Speaches utterance completed + empty-buffer error on commit cleanly as done", async () => {
    let upstreamBeta: string | null = "unexpected";

    const upstreamServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request, server) {
        upstreamBeta = request.headers.get("openai-beta");
        if (server.upgrade(request)) return undefined;
        return new Response("Upgrade failed", { status: 400 });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as Record<string, unknown>;
          if (msg["type"] === "input_audio_buffer.append") {
            ws.send(
              JSON.stringify({
                type: "conversation.item.input_audio_transcription.completed",
                item_id: "speaches-1",
                transcript: "Deploy the chart",
              }),
            );
          } else if (msg["type"] === "input_audio_buffer.commit") {
            ws.send(
              JSON.stringify({
                type: "error",
                error: {
                  code: "input_audio_buffer_commit_empty",
                  message: "Error committing input audio buffer: buffer too small.",
                },
              }),
            );
          }
        },
      },
    });

    const handler = createVoiceStreamHandler({
      config: {
        url: `http://127.0.0.1:${upstreamServer.port}/v1/audio/transcriptions`,
        model: "Systran/faster-whisper-small",
        mode: "cluster",
      },
    });

    const proxyServer = Bun.serve<VoiceStreamSocketData>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request, server) {
        if (server.upgrade(request, { data: { kind: "voice-stream", userID: "user-1" } })) {
          return undefined;
        }
        return new Response("Upgrade failed", { status: 400 });
      },
      websocket: {
        open: (socket: ServerWebSocket<VoiceStreamSocketData>) => handler.open(socket),
        message: (socket: ServerWebSocket<VoiceStreamSocketData>, msg) =>
          handler.message(socket, msg),
        close: (socket: ServerWebSocket<VoiceStreamSocketData>) => handler.close(socket),
      },
    });

    try {
      const client = connectClient(`ws://127.0.0.1:${proxyServer.port}/api/voice/stream`);
      await client.waitFor((m) => m["type"] === "ready");
      expect(upstreamBeta).toBeNull();

      client.ws.send(new Uint8Array([10, 20, 30, 40]));
      const utterance = await client.waitFor((m) => m["type"] === "final");
      expect(utterance).toEqual({
        type: "final",
        itemId: "speaches-1",
        text: "Deploy the chart",
      });

      client.ws.send(JSON.stringify({ type: "commit" }));
      await client.waitFor((m) => m["type"] === "done");
      expect(client.messages.some((m) => m["type"] === "error")).toBe(false);
      await client.closed;
    } finally {
      await proxyServer.stop(true);
      await upstreamServer.stop(true);
    }
  });

  test("commit with no audio emits done immediately and cancel closes without committing", async () => {
    const upstreamTypes: string[] = [];
    const upstreamServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request, server) {
        if (server.upgrade(request)) return undefined;
        return new Response("Upgrade failed", { status: 400 });
      },
      websocket: {
        message(_ws, raw) {
          const msg = JSON.parse(String(raw)) as { type?: string };
          if (msg.type) upstreamTypes.push(msg.type);
        },
      },
    });

    const handler = createVoiceStreamHandler({
      config: {
        url: `http://127.0.0.1:${upstreamServer.port}/v1/audio/transcriptions`,
        model: "whisper-1",
        mode: "cluster",
      },
    });

    const proxyServer = Bun.serve<VoiceStreamSocketData>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request, server) {
        if (server.upgrade(request, { data: { kind: "voice-stream", userID: "user-1" } })) {
          return undefined;
        }
        return new Response("Upgrade failed", { status: 400 });
      },
      websocket: {
        open: (socket: ServerWebSocket<VoiceStreamSocketData>) => handler.open(socket),
        message: (socket: ServerWebSocket<VoiceStreamSocketData>, msg) =>
          handler.message(socket, msg),
        close: (socket: ServerWebSocket<VoiceStreamSocketData>) => handler.close(socket),
      },
    });

    try {
      // 1. Commit with no audio -> immediate done
      const emptyCommit = connectClient(`ws://127.0.0.1:${proxyServer.port}/api/voice/stream`);
      await emptyCommit.waitFor((m) => m["type"] === "ready");
      emptyCommit.ws.send(JSON.stringify({ type: "commit" }));
      await emptyCommit.waitFor((m) => m["type"] === "done");
      await emptyCommit.closed;

      // 2. Cancel after sending audio -> closes immediately without commit
      const cancelled = connectClient(`ws://127.0.0.1:${proxyServer.port}/api/voice/stream`);
      await cancelled.waitFor((m) => m["type"] === "ready");
      cancelled.ws.send(new Uint8Array([1, 2, 3, 4]));
      cancelled.ws.send(JSON.stringify({ type: "cancel" }));
      const closeInfo = await cancelled.closed;
      expect(closeInfo.code).toBe(1000);
      expect(upstreamTypes).not.toContain("input_audio_buffer.commit");
    } finally {
      await proxyServer.stop(true);
      await upstreamServer.stop(true);
    }
  });

  test("enforces concurrency cap with voice.stream_busy (1013) and forwards upstream/frame errors", async () => {
    const upstreamServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request, server) {
        if (server.upgrade(request)) return undefined;
        return new Response("Upgrade failed", { status: 400 });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as Record<string, unknown>;
          if (msg["type"] === "input_audio_buffer.append") {
            ws.send(
              JSON.stringify({
                type: "error",
                error: { code: "invalid_audio", message: "Corrupt PCM payload" },
              }),
            );
          }
        },
      },
    });

    const handler = createVoiceStreamHandler({
      config: {
        url: `http://127.0.0.1:${upstreamServer.port}/v1/audio/transcriptions`,
        model: "whisper-1",
        mode: "cluster",
      },
      maxConcurrent: 1,
    });

    const proxyServer = Bun.serve<VoiceStreamSocketData>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request, server) {
        if (server.upgrade(request, { data: { kind: "voice-stream", userID: "user-1" } })) {
          return undefined;
        }
        return new Response("Upgrade failed", { status: 400 });
      },
      websocket: {
        open: (socket: ServerWebSocket<VoiceStreamSocketData>) => handler.open(socket),
        message: (socket: ServerWebSocket<VoiceStreamSocketData>, msg) =>
          handler.message(socket, msg),
        close: (socket: ServerWebSocket<VoiceStreamSocketData>) => handler.close(socket),
      },
    });

    try {
      const first = connectClient(`ws://127.0.0.1:${proxyServer.port}/api/voice/stream`);
      await first.waitFor((m) => m["type"] === "ready");

      // Second concurrent client rejected with voice.stream_busy and 1013
      const second = connectClient(`ws://127.0.0.1:${proxyServer.port}/api/voice/stream`);
      const busy = await second.waitFor((m) => m["type"] === "error");
      expect(busy).toMatchObject({ type: "error", code: "voice.stream_busy" });
      const secondClose = await second.closed;
      expect(secondClose.code).toBe(1013);

      // Upstream error forwarded cleanly
      first.ws.send(new Uint8Array([9, 8, 7, 6]));
      const forwardedError = await first.waitFor((m) => m["type"] === "error");
      expect(forwardedError).toEqual({
        type: "error",
        code: "voice.invalid_audio",
        message: "Corrupt PCM payload",
      });

      // Closing first releases the concurrency slot
      first.ws.send(JSON.stringify({ type: "cancel" }));
      await first.closed;

      // Third client now succeeds, and oversized binary frame is rejected with 1009
      const third = connectClient(`ws://127.0.0.1:${proxyServer.port}/api/voice/stream`);
      await third.waitFor((m) => m["type"] === "ready");
      third.ws.send(new Uint8Array(VOICE_STREAM_MAX_FRAME_BYTES + 1));
      const frameErr = await third.waitFor((m) => m["type"] === "error");
      expect(frameErr).toMatchObject({ type: "error", code: "voice.clip_too_large" });
      const thirdClose = await third.closed;
      expect(thirdClose.code).toBe(1009);
    } finally {
      await proxyServer.stop(true);
      await upstreamServer.stop(true);
    }
  });
});
