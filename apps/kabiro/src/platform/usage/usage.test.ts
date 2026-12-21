import { describe, expect, test } from "bun:test";
import { createModelUsage, extractRelayUsage, recordRelayUsage, type UsageEntry } from "./journal";
import { monthLocalBounds } from "./policy";

describe("Relay usage extraction & recording", () => {
  test.each([
    [
      "openai chat/completions SSE",
      "openai",
      [
        'data: {"choices":[{"delta":{"content":"hi"}}]}',
        'data: {"usage":{"prompt_tokens":120,"completion_tokens":40,"prompt_tokens_details":{"cached_tokens":20},"completion_tokens_details":{"reasoning_tokens":10}}}',
        "data: [DONE]",
      ].join("\n\n"),
      { input: 100, output: 40, cacheRead: 20, cacheWrite: 0, reasoning: 10 },
    ],
    [
      "openai responses SSE",
      "openai",
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":150,"output_tokens":50,"input_tokens_details":{"cached_tokens":30},"output_tokens_details":{"reasoning_tokens":15}}}}\n\n',
      { input: 120, output: 50, cacheRead: 30, cacheWrite: 0, reasoning: 15 },
    ],
    [
      "anthropic messages SSE merges message_start and message_delta",
      "anthropic",
      [
        'data: {"type":"message_start","message":{"usage":{"input_tokens":110,"output_tokens":1,"cache_read_input_tokens":30,"cache_creation_input_tokens":12}}}',
        'data: {"type":"message_delta","usage":{"output_tokens":48}}',
        'data: {"type":"message_stop"}',
      ].join("\n\n"),
      { input: 110, output: 48, cacheRead: 30, cacheWrite: 12, reasoning: null },
    ],
    [
      "google usageMetadata JSON",
      "google",
      JSON.stringify({
        usageMetadata: {
          promptTokenCount: 200,
          candidatesTokenCount: 35,
          thoughtsTokenCount: 15,
          cachedContentTokenCount: 50,
        },
      }),
      { input: 150, output: 50, cacheRead: 50, cacheWrite: 0, reasoning: 15 },
    ],
    [
      "anthropic messages SSE preserves cacheWrite even with openai fallback provider",
      "openai",
      [
        'data: {"type":"message_start","message":{"usage":{"input_tokens":110,"output_tokens":1,"cache_read_input_tokens":30,"cache_creation_input_tokens":12}}}',
        'data: {"type":"message_delta","usage":{"output_tokens":48}}',
        'data: {"type":"message_stop"}',
      ].join("\n\n"),
      { input: 110, output: 48, cacheRead: 30, cacheWrite: 12, reasoning: null },
    ],
    [
      "truncated oversized OpenAI responses tail extracts trailing usage",
      "openai",
      `${"x".repeat(400)}","usage":{"input_tokens":200,"output_tokens":60,"input_tokens_details":{"cached_tokens":40},"output_tokens_details":{"reasoning_tokens":20}}}}`,
      { input: 160, output: 60, cacheRead: 40, cacheWrite: 0, reasoning: 20 },
    ],
    [
      "50+ Google Gemini SSE chunks retain final cumulative usageMetadata",
      "google",
      Array.from(
        { length: 50 },
        (_, i) =>
          `data: {"usageMetadata":{"promptTokenCount":200,"candidatesTokenCount":${i + 1},"thoughtsTokenCount":5,"cachedContentTokenCount":50}}`,
      ).join("\n\n"),
      { input: 150, output: 55, cacheRead: 50, cacheWrite: 0, reasoning: 5 },
    ],
    ["empty or non-usage payload returns null", "openai", "data: [DONE]\n\n", null],
  ] as const)("extractRelayUsage (%s)", (_label, provider, raw, expected) => {
    expect(extractRelayUsage(raw, provider)).toEqual(expected);
  });

  test("recordRelayUsage issues an atomic increment update on usage_operation", async () => {
    const updates: Array<{ set: Record<string, unknown>; where: unknown }> = [];
    const db = {
      update: () => ({
        set: (set: Record<string, unknown>) => ({
          where: async (where: unknown) => {
            updates.push({ set, where });
          },
        }),
      }),
    };
    await recordRelayUsage({ db } as never, "turn:1", {
      input: 100,
      output: 40,
      cacheRead: 20,
      cacheWrite: 5,
    });
    expect(updates).toHaveLength(1);
    expect(Object.keys(updates[0]?.set ?? {}).sort()).toEqual([
      "cacheReadTokens",
      "cacheWriteTokens",
      "inputTokens",
      "outputTokens",
      "steps",
    ]);
  });
});

describe("AI SDK usage sink & month bounds", () => {
  test("records provider counters, settles unobserved failures, and computes month bounds", async () => {
    const [entries, settled]: [UsageEntry[], string[]] = [[], []];
    const abort = new AbortController();
    const sink = {
      begin: async () => {},
      record: async (e: UsageEntry) => void entries.push(e),
      settle: async (o: UsageEntry["outcome"]) => void settled.push(o),
    };

    const anthropic = createModelUsage(sink, "anthropic", abort.signal);
    await anthropic.begin();
    await anthropic.onStepFinish({
      finishReason: "stop",
      usage: {
        raw: {
          input_tokens: 120,
          output_tokens: 45,
          cache_read_input_tokens: 30,
          cache_creation_input_tokens: 10,
          output_tokens_details: { thinking_tokens: 15 },
        },
      } as never,
    });
    await anthropic.finish(false);
    expect([entries[0]?.counters, settled]).toEqual([
      { input: 120, output: 45, cacheRead: 30, cacheWrite: 10, reasoning: 15 },
      ["completed"],
    ]);

    const failed = createModelUsage(sink, "openai", abort.signal);
    await failed.begin();
    await failed.finish(true);
    expect([entries.length, settled.at(-1)]).toEqual([1, "failed"]);

    expect(monthLocalBounds("2026-12")).toEqual({
      startLocal: "2026-12-01 00:00:00",
      endLocal: "2027-01-01 00:00:00",
    });
  });
});
