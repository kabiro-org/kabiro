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
    id = "event-owned",
  ): SessionUsageRecorded => ({
    id,
    created: 1_700_000_000_000,
    type: "session.usage.recorded",
    durable: { aggregateID: "session-owned", seq: 2, version: 1 },
    data: {
      sessionID: "session-owned",
      source,
      cost: 0,
      tokens: { input: 100, output: 20, reasoning: 30, cache: { read: 40, write: 5 } },
    },
  });

  test.each([
    ["generate", "step"],
    ["title", "title"],
    ["compaction", "compaction"],
  ] as const)(
    "maps %s usage event to %s and rejects mismatched session",
    (source, expectedSource) => {
      const ev = mkEvent(source);
      expect(openCodeUsageEntry(ev, "session-owned")).toEqual({
        eventID: ev.id,
        source: expectedSource,
        outcome: "completed",
        counters: { input: 100, output: 50, reasoning: 30, cacheRead: 40, cacheWrite: 5 },
        occurredAt: new Date(ev.created).toISOString(),
      });
      expect(openCodeUsageEntry(ev, "another-session")).toBeNull();
    },
  );

  test("drains OpenCode log with event deduplication and totals tokens", async () => {
    const [ev1, ev2] = [mkEvent("generate", "evt-1"), mkEvent("title", "evt-2")];
    const totals = await drainOpenCodeUsage({
      sessionID: "session-owned",
      async *log() {
        yield ev1;
        yield ev1;
        yield ev2;
        yield { type: "log.synced", aggregateID: "session-owned", seq: 3 };
      },
    });
    expect(totals).toEqual({ steps: 2, input: 200, output: 100, cacheRead: 80, cacheWrite: 10 });

    const failure: SessionStepFailed = {
      id: "event-owned",
      created: Date.now(),
      type: "session.step.failed",
      durable: { aggregateID: "session-owned", seq: 1, version: 1 },
      data: {
        sessionID: "session-owned",
        assistantMessageID: "message-owned",
        error: { type: "provider_error", message: "Provider timeout", status: 504 },
      },
    };
    expect(openCodeUsageEntry(failure, "session-owned")).toMatchObject({
      outcome: "failed",
      counters: { input: null, output: null },
    });
  });

  test("lists OpenCode session tree across paginated levels", async () => {
    const pages: Record<string, Array<{ id: string }>> = {
      root: [{ id: "child-a" }, { id: "child-b" }],
      "child-a": [{ id: "grandchild" }],
    };
    const tree = await listOpenCodeSessionTree(
      {
        session: {
          list: async ({ parentID }) => ({ data: pages[parentID ?? ""] ?? [], cursor: {} }),
        },
      },
      "root",
    );
    expect(tree).toEqual(["root", "child-a", "child-b", "grandchild"]);
  });
});

describe("AI SDK usage sink", () => {
  test("records OpenAI/Anthropic counters and settles unobserved failures cleanly", async () => {
    const [entries, settled]: [UsageEntry[], string[]] = [[], []];
    const abort = new AbortController();
    const sink = {
      begin: async () => {},
      record: async (e: UsageEntry) => void entries.push(e),
      settle: async (outcome: UsageEntry["outcome"]) => void settled.push(outcome),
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
    expect(entries).toHaveLength(1);
    expect(entries[0]?.counters).toEqual({
      input: 120,
      output: 45,
      cacheRead: 30,
      cacheWrite: 10,
      reasoning: 15,
    });
    expect(settled).toEqual(["completed"]);

    const failed = createModelUsage(sink, "openai", abort.signal);
    await failed.begin();
    await failed.finish(true);
    expect(entries.at(-1)?.source).toBe("unobserved");
    expect(settled.at(-1)).toBe("failed");
  });

  test("recordedModelUsage deduplicates events, retries after failure, and upserts cumulative totals", async () => {
    const upserts: Array<Record<string, unknown>> = [];
    let failNext = false;
    const db = {
      insert: () => ({
        values: (values: Record<string, unknown>) => ({
          onConflictDoUpdate: () => ({
            returning: async () => {
              if (failNext) {
                failNext = false;
                throw new Error("transient db write error");
              }
              upserts.push(values);
              return [{ projectId: null }];
            },
          }),
        }),
      }),
      execute: async () => [],
    };
    const sink = recordedModelUsage({ db } as unknown as Parameters<typeof recordedModelUsage>[0], {
      id: "op-1",
      projectID: null,
      userID: null,
      purpose: "requirements",
      provider: "openai",
      model: "gpt-test",
    });

    const step1: UsageEntry = {
      eventID: "step:1",
      source: "step",
      outcome: "completed",
      counters: { input: 10, output: 5, reasoning: 0, cacheRead: 2, cacheWrite: 1 },
      occurredAt: new Date().toISOString(),
    };
    await sink.begin();
    await sink.record(step1);
    await sink.record(step1);
    expect(upserts).toHaveLength(2);
    expect(upserts[1]).toMatchObject({
      steps: 1,
      inputTokens: 10n,
      outputTokens: 5n,
      cacheReadTokens: 2n,
      cacheWriteTokens: 1n,
    });

    failNext = true;
    await expect(sink.record({ ...step1, eventID: "step:2" })).rejects.toThrow(
      "transient db write error",
    );
    await sink.record({ ...step1, eventID: "step:2" });
    await sink.settle("completed");
    expect(upserts.at(-1)).toMatchObject({
      steps: 2,
      inputTokens: 20n,
      outputTokens: 10n,
      cacheReadTokens: 4n,
      cacheWriteTokens: 2n,
    });
    expect(upserts.at(-1)?.["settledAt"]).toBeInstanceOf(Date);
  });
});

describe("monthLocalBounds", () => {
  test("computes calendar month bounds including year rollover", () => {
    expect(monthLocalBounds("2026-12")).toEqual({
      startLocal: "2026-12-01 00:00:00",
      endLocal: "2027-01-01 00:00:00",
    });
  });
});
