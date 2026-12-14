import { describe, expect, test } from "bun:test";
import type { SessionStepFailed, SessionUsageRecorded } from "@opencode/client";
import { defaultExecutionPolicy } from "#domain/usage";
import { buildSpendingBudget, monthLocalBounds } from "./budget";
import {
  createMastraUsage,
  createUsageJournal,
  drainOpenCodeUsage,
  openCodeUsageEntry,
  type UsageEntry,
} from "./journal";

const CODING_ALLOWANCE_DENIAL =
  "Kabiro Coding allowance paused subsequent inference. Existing code is retained; resume explicitly after reset or an allowance increase.";

describe("OpenCode usage accounting", () => {
  const mkEvent = (
    source: "generate" | "title" | "compaction" = "generate",
  ): SessionUsageRecorded => ({
    id: "event-owned",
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

  test("drains OpenCode log with sequence deduplication and filters exact local 403 denial", async () => {
    const ev = mkEvent("generate");
    const records: Array<{ eventID: string; source: string; sequence: number }> = [];
    const advanced: number[] = [];
    const seq = await drainOpenCodeUsage({
      sessionID: "session-owned",
      after: 1,
      async *log(after) {
        expect(after).toBe(1);
        yield { ...ev, durable: { ...ev.durable, seq: 1 } };
        yield ev;
        yield ev;
        yield { type: "log.synced", aggregateID: "session-owned", seq: 3 };
      },
      record: async (entry, sequence) =>
        void records.push({ eventID: entry.eventID, source: entry.source, sequence }),
      advance: async (sequence) => void advanced.push(sequence),
    });
    expect(records).toEqual([{ eventID: ev.id, source: "step", sequence: 2 }]);
    expect(advanced).toEqual([3]);
    expect(seq).toBe(3);

    const failure: SessionStepFailed = {
      id: "event-owned",
      created: Date.now(),
      type: "session.step.failed",
      durable: { aggregateID: "session-owned", seq: 1, version: 1 },
      data: {
        sessionID: "session-owned",
        assistantMessageID: "message-owned",
        error: { type: "access_denied", message: CODING_ALLOWANCE_DENIAL, status: 403 },
      },
    };
    expect(openCodeUsageEntry(failure, "session-owned")).toBeNull();
    failure.data.error.message = "Provider timeout";
    expect(openCodeUsageEntry(failure, "session-owned")).toMatchObject({
      outcome: "failed",
      counters: { input: null, output: null },
    });
  });
});

describe("Mastra usage sink", () => {
  test("records OpenAI/Anthropic counters and settles unobserved failures cleanly", async () => {
    const entries: UsageEntry[] = [];
    const settled: string[] = [];
    const abort = new AbortController();
    const sink = {
      begin: async () => {},
      record: async (e: UsageEntry) => void entries.push(e),
      settle: async (outcome: UsageEntry["outcome"]) => void settled.push(outcome),
    };

    const anthropic = createMastraUsage(sink, "anthropic", abort.signal);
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

    const failed = createMastraUsage(sink, "openai", abort.signal);
    await failed.begin();
    await failed.finish(true);
    expect(entries.at(-1)?.source).toBe("unobserved");
    expect(settled.at(-1)).toBe("failed");
  });
});

describe("2-scope budget evaluation", () => {
  test("evaluates installation and project scopes with project priority", () => {
    const kabiro = { ...defaultExecutionPolicy(), spendingUSD: 100 };
    const project = { ...defaultExecutionPolicy(), spendingUSD: 20 };
    const budget = buildSpendingBudget({
      policy: {
        kabiro,
        project,
        effective: project,
        timezone: "UTC",
        version: 1,
      },
      usage: {
        kabiroCost: "85000000000",
        kabiroUnknown: false,
        projectCost: "20000000000",
        projectUnknown: false,
        currentMonth: "2026-12",
        reset: new Date("2027-01-01T00:00:00.000Z"),
      },
      projectID: crypto.randomUUID(),
    });
    expect(budget.scopes.map((s) => s.kind)).toEqual(["installation", "project"]);
    expect(budget.allowed).toBe(false);
    expect(budget.blockingKind).toBe("project");
    expect(budget.warning).toBe(true);
    expect(budget.warningKind).toBe("project");
    expect(monthLocalBounds("2026-12")).toEqual({
      startLocal: "2026-12-01 00:00:00",
      endLocal: "2027-01-01 00:00:00",
    });
  });
});

describe("usage journal shared deduplication and cursor cleanup", () => {
  test("shares dedup and cursor state per database.client, prevents concurrent double-counts, retries after failure, and clears cursors on settle", async () => {
    // postgres.js clients are callable functions; ensure WeakMap keys them cleanly.
    const client = Object.assign(() => Promise.resolve([]), {});
    let updateCalls = 0;
    let failNextUpdate = false;
    let releaseFirstUpdate: (() => void) | undefined;
    let notifyUpdateStarted: (() => void) | undefined;
    const firstUpdateStarted = new Promise<void>((r) => {
      notifyUpdateStarted = r;
    });
    let blockFirstUpdate = true;
    const db = {
      select() {
        return {
          from() {
            return {
              where() {
                return {
                  limit: async () => [{ rate: null, settledAt: null }],
                };
              },
            };
          },
        };
      },
      update() {
        return {
          set(values: Record<string, unknown>) {
            return {
              where() {
                if ("settledAt" in values) {
                  return { returning: async () => [] };
                }
                const run = async () => {
                  updateCalls++;
                  if (blockFirstUpdate) {
                    blockFirstUpdate = false;
                    notifyUpdateStarted?.();
                    await new Promise<void>((r) => {
                      releaseFirstUpdate = r;
                    });
                  }
                  if (failNextUpdate) {
                    failNextUpdate = false;
                    throw new Error("transient db write error");
                  }
                };
                return Object.assign(run(), { returning: async () => [] });
              },
            };
          },
        };
      },
    };
    const database = { client, db } as unknown as Parameters<typeof createUsageJournal>[0];
    const journalA = createUsageJournal(database);
    const journalB = createUsageJournal(database);
    const sampleEntry: UsageEntry = {
      eventID: "evt-1",
      source: "step",
      outcome: "completed",
      counters: { input: 10, output: 5, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      occurredAt: new Date().toISOString(),
    };

    // Concurrent calls across two journal instances sharing the same client only write once.
    const first = journalA.record("op-1", sampleEntry, { sessionID: "sess-a", sequence: 4 });
    const duplicate = journalB.record("op-1", sampleEntry, { sessionID: "sess-a", sequence: 4 });
    await duplicate;
    await firstUpdateStarted;
    expect(updateCalls).toBe(1);
    releaseFirstUpdate?.();
    await first;
    expect(updateCalls).toBe(1);
    expect(await journalB.cursor("op-1", "sess-a")).toBe(4);

    // Failed DB update removes eventID from seen so retry succeeds.
    failNextUpdate = true;
    await expect(journalA.record("op-1", { ...sampleEntry, eventID: "evt-2" })).rejects.toThrow(
      "transient db write error",
    );
    await journalB.record("op-1", { ...sampleEntry, eventID: "evt-2" });
    expect(updateCalls).toBe(3);

    // Settling removes all session cursors for that operation without affecting other operations.
    await journalA.advance("op-1", "sess-b", 9);
    await journalA.advance("op-2", "sess-a", 7);
    await journalB.settle("op-1", "completed");
    expect(await journalA.cursor("op-1", "sess-a")).toBe(0);
    expect(await journalA.cursor("op-1", "sess-b")).toBe(0);
    expect(await journalA.cursor("op-2", "sess-a")).toBe(7);
  });
});
