import { describe, expect, test } from "bun:test";
import type { SessionStepFailed, SessionUsageRecorded } from "@opencode/client";
import {
  createModelUsage,
  drainOpenCodeUsage,
  listOpenCodeSessionTree,
  openCodeUsageEntry,
  recordedModelUsage,
  type UsageEntry,
} from "./journal";
import { monthLocalBounds } from "./policy-views";

describe("OpenCode usage accounting", () => {
  const mkEvent = (
    source: "generate" | "title" | "compaction" = "generate",
    id = "e1",
  ): SessionUsageRecorded => ({
    id,
    created: 1_700_000_000_000,
    type: "session.usage.recorded",
    durable: { aggregateID: "s1", seq: 2, version: 1 },
    data: {
      sessionID: "s1",
      source,
      cost: 0,
      tokens: { input: 100, output: 20, reasoning: 30, cache: { read: 40, write: 5 } },
    },
  });

  test.each([
    ["generate", "step"],
    ["title", "title"],
    ["compaction", "compaction"],
  ] as const)("maps %s to %s and rejects mismatched session", (source, expectedSource) => {
    const ev = mkEvent(source);
    expect(openCodeUsageEntry(ev, "s1")).toMatchObject({
      eventID: ev.id,
      source: expectedSource,
      outcome: "completed",
      counters: { input: 100, output: 50, reasoning: 30, cacheRead: 40, cacheWrite: 5 },
    });
    expect(openCodeUsageEntry(ev, "other")).toBeNull();
  });

  test("drains OpenCode log with deduplication, maps step failures, and lists session tree", async () => {
    const [ev1, ev2] = [mkEvent("generate", "e1"), mkEvent("title", "e2")];
    expect(
      await drainOpenCodeUsage({
        sessionID: "s1",
        async *log() {
          yield ev1;
          yield ev1;
          yield ev2;
          yield { type: "log.synced", aggregateID: "s1", seq: 3 };
        },
      }),
    ).toEqual({ steps: 2, input: 200, output: 100, cacheRead: 80, cacheWrite: 10 });

    const failure: SessionStepFailed = {
      id: "f1",
      created: Date.now(),
      type: "session.step.failed",
      durable: { aggregateID: "s1", seq: 1, version: 1 },
      data: {
        sessionID: "s1",
        assistantMessageID: "m1",
        error: { type: "provider_error", message: "timeout", status: 504 },
      },
    };
    expect(openCodeUsageEntry(failure, "s1")).toMatchObject({
      outcome: "failed",
      counters: { input: null, output: null },
    });

    const pages: Record<string, Array<{ id: string }>> = {
      root: [{ id: "a" }, { id: "b" }],
      a: [{ id: "c" }],
    };
    expect(
      await listOpenCodeSessionTree(
        {
          session: {
            list: async ({ parentID }) => ({ data: pages[parentID ?? ""] ?? [], cursor: {} }),
          },
        },
        "root",
      ),
    ).toEqual(["root", "a", "b", "c"]);
  });
});

describe("AI SDK usage sink & month bounds", () => {
  test("records counters, settles unobserved failures, deduplicates, retries, and computes month bounds", async () => {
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
    expect([entries.at(-1)?.source, settled.at(-1)]).toEqual(["unobserved", "failed"]);

    const upserts: Array<Record<string, unknown>> = [];
    let failNext = false;
    const db = {
      insert: () => ({
        values: (v: Record<string, unknown>) => ({
          onConflictDoUpdate: () => ({
            returning: async () => {
              if (failNext) {
                failNext = false;
                throw new Error("transient");
              }
              upserts.push(v);
              return [{ projectId: null }];
            },
          }),
        }),
      }),
      execute: async () => [],
    };
    const rec = recordedModelUsage({ db } as unknown as Parameters<typeof recordedModelUsage>[0], {
      id: "op-1",
      projectID: null,
      userID: null,
      purpose: "requirements",
      provider: "openai",
      model: "gpt-test",
    });
    const step: UsageEntry = {
      eventID: "step:1",
      source: "step",
      outcome: "completed",
      counters: { input: 10, output: 5, reasoning: 0, cacheRead: 2, cacheWrite: 1 },
      occurredAt: new Date().toISOString(),
    };
    await rec.begin();
    await rec.record(step);
    await rec.record(step);
    expect([upserts.length, upserts[1]]).toEqual([
      2,
      expect.objectContaining({
        steps: 1,
        inputTokens: 10n,
        outputTokens: 5n,
        cacheReadTokens: 2n,
        cacheWriteTokens: 1n,
      }),
    ]);
    failNext = true;
    await expect(rec.record({ ...step, eventID: "step:2" })).rejects.toThrow("transient");
    await rec.record({ ...step, eventID: "step:2" });
    await rec.settle("completed");
    expect(upserts.at(-1)).toMatchObject({
      steps: 2,
      inputTokens: 20n,
      outputTokens: 10n,
      cacheReadTokens: 4n,
      cacheWriteTokens: 2n,
    });
    expect(upserts.at(-1)?.["settledAt"]).toBeInstanceOf(Date);
    expect(monthLocalBounds("2026-12")).toEqual({
      startLocal: "2026-12-01 00:00:00",
      endLocal: "2027-01-01 00:00:00",
    });
  });
});
