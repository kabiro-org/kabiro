import { expect, test } from "bun:test";
import { generateProjectResponse } from "./adapter";
import { createProjectStreamRuntime } from "./stream-runtime";

function startMockStreamProvider(chunks: string[], gate: Promise<void>, onPrefix?: () => void) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream({
          async start(controller) {
            const emit = (content: string, finished = false) =>
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({
                    id: "owned-resumable",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "owned-stream",
                    choices: [
                      {
                        index: 0,
                        delta: finished ? {} : { role: "assistant", content },
                        finish_reason: finished ? "stop" : null,
                      },
                    ],
                  })}\n\n`,
                ),
              );
            emit(chunks[0] ?? "");
            onPrefix?.();
            await gate;
            for (const chunk of chunks.slice(1)) {
              emit(chunk);
            }
            emit("", true);
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
}

test("late observer replays cached answer chunks and tails live chunks from Mastra resumable stream", async () => {
  const runtime = createProjectStreamRuntime({ cleanupTimeoutMs: 5_000 });
  const runId = crypto.randomUUID();
  const prefixPublished = Promise.withResolvers<void>();
  const releaseTail = Promise.withResolvers<void>();
  const provider = startMockStreamProvider(
    ['{"output":{"kind":"answer","message":"**Cached prefix**', ' and live tail","citations":[]}}'],
    releaseTail.promise,
  );
  const initialParts: string[] = [];
  const observedParts: string[] = [];
  const replayed = Promise.withResolvers<void>();
  const pending = generateProjectResponse({
    runId,
    streamRuntime: runtime,
    mode: "plan",
    modelId: "owned-stream",
    connection: { baseURL: `http://127.0.0.1:${provider.port}/v1`, apiKey: "owned" },
    prompt: "Say hello",
    history: [],
    signal: AbortSignal.timeout(5_000),
    research: {
      search: async () => [],
      read: async () => {
        throw new Error("Unused");
      },
    },
    answerText: async (text) => {
      initialParts.push(text);
      prefixPublished.resolve();
    },
  });
  void pending.catch(() => {});
  try {
    await prefixPublished.promise;
    expect(initialParts).toEqual(["**Cached prefix**"]);

    // Attach a brand-new observer AFTER the first chunk was already emitted.
    const observation = runtime.observeAnswerText(runId, {
      signal: AbortSignal.timeout(5_000),
      onText: (text) => {
        observedParts.push(text);
        if (text === "**Cached prefix**") replayed.resolve();
      },
    });
    await replayed.promise;
    expect(observedParts).toEqual(["**Cached prefix**"]);

    // Release the rest of the provider stream; both primary and observer finish.
    releaseTail.resolve();
    const [result] = await Promise.all([pending, observation]);
    expect(result).toMatchObject({
      kind: "answer",
      message: "**Cached prefix** and live tail",
    });
    expect(observedParts.at(-1)).toBe("**Cached prefix** and live tail");
  } finally {
    releaseTail.resolve();
    await pending.catch(() => {});
    await runtime.shutdown();
    await provider.stop(true);
  }
});

test("detaching an observer stops its subscription without interrupting the running agent", async () => {
  const runtime = createProjectStreamRuntime({ cleanupTimeoutMs: 5_000 });
  const runId = crypto.randomUUID();
  const prefixPublished = Promise.withResolvers<void>();
  const releaseTail = Promise.withResolvers<void>();
  const provider = startMockStreamProvider(
    ['{"output":{"kind":"answer","message":"Hello', ' world","citations":[]}}'],
    releaseTail.promise,
  );
  const observerAbort = new AbortController();
  const observedParts: string[] = [];
  const observedFirst = Promise.withResolvers<void>();

  const pending = generateProjectResponse({
    runId,
    streamRuntime: runtime,
    mode: "plan",
    modelId: "owned-stream",
    connection: { baseURL: `http://127.0.0.1:${provider.port}/v1`, apiKey: "owned" },
    prompt: "Say hello",
    history: [],
    signal: AbortSignal.timeout(5_000),
    research: {
      search: async () => [],
      read: async () => {
        throw new Error("Unused");
      },
    },
    answerText: async () => {
      prefixPublished.resolve();
    },
  });
  void pending.catch(() => {});
  try {
    await prefixPublished.promise;
    const observation = runtime.observeAnswerText(runId, {
      signal: observerAbort.signal,
      onText: (text) => {
        observedParts.push(text);
        observedFirst.resolve();
      },
    });
    await observedFirst.promise;
    observerAbort.abort();
    await observation.catch(() => {});

    releaseTail.resolve();
    const result = await pending;
    expect(result).toMatchObject({ kind: "answer", message: "Hello world" });
    expect(observedParts).toEqual(["Hello"]);
  } finally {
    releaseTail.resolve();
    await pending.catch(() => {});
    await runtime.shutdown();
    await provider.stop(true);
  }
});

test("background stream without an initial answerText callback is still observable", async () => {
  const runtime = createProjectStreamRuntime({ cleanupTimeoutMs: 5_000 });
  const runId = crypto.randomUUID();
  const prefixSent = Promise.withResolvers<void>();
  const releaseTail = Promise.withResolvers<void>();
  const provider = startMockStreamProvider(
    ['{"output":{"kind":"answer","message":"Background', ' reply","citations":[]}}'],
    releaseTail.promise,
    () => prefixSent.resolve(),
  );
  const observedParts: string[] = [];
  const observedFirst = Promise.withResolvers<void>();

  const pending = generateProjectResponse({
    runId,
    streamRuntime: runtime,
    mode: "plan",
    modelId: "owned-stream",
    connection: { baseURL: `http://127.0.0.1:${provider.port}/v1`, apiKey: "owned" },
    prompt: "Say hello",
    history: [],
    signal: AbortSignal.timeout(5_000),
    research: {
      search: async () => [],
      read: async () => {
        throw new Error("Unused");
      },
    },
  });
  void pending.catch(() => {});
  try {
    await prefixSent.promise;
    const observation = runtime.observeAnswerText(runId, {
      signal: AbortSignal.timeout(5_000),
      onText: (text) => {
        observedParts.push(text);
        observedFirst.resolve();
      },
    });
    await observedFirst.promise;
    releaseTail.resolve();
    const [result] = await Promise.all([pending, observation]);
    expect(result).toMatchObject({ kind: "answer", message: "Background reply" });
    expect(observedParts.at(-1)).toBe("Background reply");
  } finally {
    releaseTail.resolve();
    await pending.catch(() => {});
    await runtime.shutdown();
    await provider.stop(true);
  }
});

test("progress events publish and fan out across Mastra CachingPubSub subscribers", async () => {
  const runtime = createProjectStreamRuntime({ cleanupTimeoutMs: 5_000 });
  const runId = crypto.randomUUID();
  const received: { phase: string; completedLookups: number }[] = [];
  const gotTwo = Promise.withResolvers<void>();
  const unsubscribe = await runtime.subscribeProgress(runId, (value) => {
    received.push(value);
    if (received.length === 2) gotTwo.resolve();
  });
  try {
    await runtime.publishProgress(runId, { phase: "searching", completedLookups: 0 });
    await runtime.publishProgress(runId, { phase: "reading", completedLookups: 3 });
    await gotTwo.promise;
    expect(received).toEqual([
      { phase: "searching", completedLookups: 0 },
      { phase: "reading", completedLookups: 3 },
    ]);
  } finally {
    await unsubscribe();
    await runtime.shutdown();
  }
});
