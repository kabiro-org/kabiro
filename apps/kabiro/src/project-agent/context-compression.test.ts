import { expect, test } from "bun:test";
import type { ConversationEntry } from "../conversations/store";
import { createMastraRuntime } from "../mastra/runtime-api";
import { compressOmittedBackground } from "./context-compression";

function bgEntry(ordinal: number, body: string): ConversationEntry {
  return {
    id: crypto.randomUUID(),
    ordinal,
    kind: "agent-message",
    actor: "project-agent",
    mode: "plan",
    body,
    payload: {},
    citations: [{ source: "knowledge", id: crypto.randomUUID(), label: `Guide ${ordinal}` }],
    inReplyToEntryId: null,
    requirementRevisionId: null,
    createdAt: "2026-12-03T00:00:00Z",
  };
}

test("compressOmittedBackground summarizes omitted prose via Mastra and caches by content digest", async () => {
  let requests = 0;
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      requests++;
      return Response.json({
        id: "comp-1",
        object: "chat.completion",
        created: 1,
        model: "owned-compress",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content:
                "- Verified Better Auth handles `/api/auth/*` (Guide 1)\n- Open question: passwordless TTL",
            },
            finish_reason: "stop",
          },
        ],
      });
    },
  });
  const runtime = createMastraRuntime({ connectionString: null });
  const omitted = [
    bgEntry(1, "Long investigation of Better Auth routes and session storage."),
    bgEntry(2, "Further notes about passwordless magic link TTL options."),
  ];
  try {
    const first = await compressOmittedBackground({
      omitted,
      modelId: "owned-compress",
      connection: { baseURL: `http://127.0.0.1:${provider.port}/v1`, apiKey: "owned" },
      signal: AbortSignal.timeout(5_000),
      runtime,
    });
    expect(first).toContain("Better Auth");
    expect(requests).toBe(1);

    // Second call with identical omitted entries hits the Mastra cache with zero extra LLM calls.
    const second = await compressOmittedBackground({
      omitted,
      modelId: "owned-compress",
      connection: { baseURL: `http://127.0.0.1:${provider.port}/v1`, apiKey: "owned" },
      signal: AbortSignal.timeout(5_000),
      runtime,
    });
    expect(second).toBe(first);
    expect(requests).toBe(1);
  } finally {
    await runtime.shutdown();
    await provider.stop(true);
  }
});

test("compressOmittedBackground fails open when provider is unavailable", async () => {
  const provider = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response("upstream unavailable", { status: 503 });
    },
  });
  const runtime = createMastraRuntime({ connectionString: null });
  try {
    const summary = await compressOmittedBackground({
      omitted: [bgEntry(1, "Background note")],
      modelId: "owned-compress",
      connection: { baseURL: `http://127.0.0.1:${provider.port}/v1`, apiKey: "owned" },
      signal: AbortSignal.timeout(5_000),
      runtime,
    });
    expect(summary).toBeUndefined();
  } finally {
    await runtime.shutdown();
    await provider.stop(true);
  }
});
