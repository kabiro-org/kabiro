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
      { input: 120, output: 40, cacheRead: 20 },
    ],
    [
      "openai responses SSE",
      "openai",
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":150,"output_tokens":50,"input_tokens_details":{"cached_tokens":30},"output_tokens_details":{"reasoning_tokens":15}}}}\n\n',
      { input: 150, output: 50, cacheRead: 30 },
    ],
    [
      "anthropic messages SSE merges message_start and message_delta",
      "anthropic",
      [
        'data: {"type":"message_start","message":{"usage":{"input_tokens":110,"output_tokens":1,"cache_read_input_tokens":30,"cache_creation_input_tokens":12}}}',
        'data: {"type":"message_delta","usage":{"output_tokens":48}}',
        'data: {"type":"message_stop"}',
      ].join("\n\n"),
      { input: 152, output: 48, cacheRead: 30 },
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
      { input: 200, output: 50, cacheRead: 50 },
    ],
    [
      "anthropic messages SSE sums cache tokens even with openai fallback provider",
      "openai",
      [
        'data: {"type":"message_start","message":{"usage":{"input_tokens":110,"output_tokens":1,"cache_read_input_tokens":30,"cache_creation_input_tokens":12}}}',
        'data: {"type":"message_delta","usage":{"output_tokens":48}}',
        'data: {"type":"message_stop"}',
      ].join("\n\n"),
      { input: 152, output: 48, cacheRead: 30 },
    ],
    [
      "truncated oversized OpenAI responses tail extracts trailing usage",
      "openai",
      `${"x".repeat(400)}","usage":{"input_tokens":200,"output_tokens":60,"input_tokens_details":{"cached_tokens":40},"output_tokens_details":{"reasoning_tokens":20}}}}`,
      { input: 200, output: 60, cacheRead: 40 },
    ],
    [
      "50+ Google Gemini SSE chunks retain final cumulative usageMetadata",
      "google",
      Array.from(
        { length: 50 },
        (_, i) =>
          `data: {"usageMetadata":{"promptTokenCount":200,"candidatesTokenCount":${i + 1},"thoughtsTokenCount":5,"cachedContentTokenCount":50}}`,
      ).join("\n\n"),
      { input: 200, output: 55, cacheRead: 50 },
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
          where: (where: unknown) => {
            updates.push({ set, where });
            return { returning: async () => [] };
          },
        }),
      }),
    };
    await recordRelayUsage({ db } as never, "turn:1", {
      input: 125,
      output: 40,
      cacheRead: 30,
    });
    expect(updates).toHaveLength(1);
    expect(Object.keys(updates[0]?.set ?? {}).sort()).toEqual([
      "cacheReadTokens",
      "inputTokens",
      "outputTokens",
    ]);
  });
});

describe("AI SDK usage sink & month bounds", () => {
  test("records provider counters, settles unobserved failures, and computes month bounds", async () => {
    const entries: UsageEntry[] = [];
    let settled = 0;
    const sink = {
      begin: async () => {},
      record: async (e: UsageEntry) => void entries.push(e),
      settle: async () => {
        settled++;
      },
    };

    const anthropic = createModelUsage(sink, "anthropic");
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
    await anthropic.finish();
    await anthropic.finish();
    expect([entries[0]?.counters, settled]).toEqual([{ input: 160, output: 45, cacheRead: 30 }, 1]);

    const failed = createModelUsage(sink, "openai");
    await failed.begin();
    await failed.finish();
    expect([entries.length, settled]).toEqual([1, 2]);

    expect(monthLocalBounds("2026-12")).toEqual({
      startLocal: "2026-12-01 00:00:00",
      endLocal: "2027-01-01 00:00:00",
    });
  });
});
