import { describe, expect, test } from "bun:test";
import type { SessionStepFailed, SessionUsageRecorded } from "@opencode/client";
import { catalogueRate, createUsageCatalogue } from "./contract-rates";
import { escapeCsvCell, formatNanoUsdDecimal, serializeCsv } from "./export";
import {
  codingAllowanceDenial,
  createMastraUsage,
  drainOpenCodeUsage,
  mastraCounters,
  openCodeUsageEntry,
  type UsageEntry,
} from "./journal";
import { buildAvailableMonths } from "./policy-views";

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

  test("maps generate/title/compaction counters, deduplicates replays, and filters only exact local 403 denial", async () => {
    for (const source of ["generate", "title", "compaction"] as const) {
      const ev = mkEvent(source);
      expect(openCodeUsageEntry(ev, "session-owned")).toEqual({
        eventID: ev.id,
        source: source === "generate" ? "step" : source,
        outcome: "completed",
        counters: { input: 100, output: 50, reasoning: 30, cacheRead: 40, cacheWrite: 5 },
        occurredAt: new Date(ev.created).toISOString(),
      });
      expect(openCodeUsageEntry(ev, "another-session")).toBeNull();
    }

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
        error: { type: "access_denied", message: codingAllowanceDenial, status: 403 },
      },
    };
    expect(openCodeUsageEntry(failure, "session-owned")).toBeNull();
    failure.data.error.message = "Unrelated provider failure";
    expect(openCodeUsageEntry(failure, "session-owned")).toMatchObject({
      outcome: "failed",
      counters: { input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null },
    });
    failure.data.error.message = codingAllowanceDenial;
    failure.data.error.status = 502;
    expect(openCodeUsageEntry(failure, "session-owned")).not.toBeNull();
  });
});

describe("Mastra counters and rate catalogue", () => {
  test("splits raw provider cache counters and records interrupted gaps once", async () => {
    expect(mastraCounters({ inputTokens: 50, outputTokens: 0 }, "openai").output).toBeNull();
    expect(
      mastraCounters(
        {
          raw: {
            raw: {
              prompt_tokens: 100,
              completion_tokens: 20,
              prompt_tokens_details: { cached_tokens: 30 },
              completion_tokens_details: { reasoning_tokens: 10 },
            },
          },
        },
        "openai",
      ),
    ).toEqual({ input: 70, output: 20, cacheRead: 30, cacheWrite: 0, reasoning: 10 });
    expect(
      mastraCounters(
        {
          raw: {
            raw: {
              input_tokens: 100,
              output_tokens: 20,
              cache_read_input_tokens: 30,
              cache_creation_input_tokens: 10,
            },
          },
        },
        "anthropic",
      ),
    ).toEqual({ input: 100, output: 20, cacheRead: 30, cacheWrite: 10, reasoning: null });
    expect(
      mastraCounters(
        {
          raw: {
            raw: {
              input_tokens: 100,
              output_tokens: 0,
              input_tokens_details: { cached_tokens: 0 },
            },
          },
        },
        "openai",
      ).output,
    ).toBe(0);
    expect(
      mastraCounters({ raw: { raw: { prompt_tokens: 100, completion_tokens: 20 } } }, "openai")
        .input,
    ).toBeNull();

    const entries: UsageEntry[] = [];
    const outcomes: string[] = [];
    let begin = 0;
    const abort = new AbortController();
    const usage = createMastraUsage(
      {
        begin: async () => void begin++,
        record: async (v) => void entries.push(v),
        settle: async (v) => void outcomes.push(v),
      },
      "openai",
      abort.signal,
    );
    await usage.begin();
    abort.abort();
    await usage.finish(true);
    await usage.finish(true);
    expect(begin).toBe(1);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      source: "unobserved",
      outcome: "interrupted",
      counters: { input: null, output: null },
    });
    expect(outcomes).toEqual(["interrupted"]);
  });

  test("catalogue selects exact model, shares refresh, and never delays reads on offline network", async () => {
    const body = {
      owned: {
        models: {
          exact: {
            cost: {
              input: 2,
              output: 10,
              cache_read: 0.2,
              context_over_200k: { input: 4, output: 15 },
            },
          },
        },
      },
    };
    expect(catalogueRate(body, "owned", "exact", "2026-10-11T00:00:00Z")?.tiers).toHaveLength(2);
    expect(
      catalogueRate(body, "owned", "exact", "2026-10-11T00:00:00Z")?.tiers[0]?.cacheWrite,
    ).toBeNull();
    expect(catalogueRate(body, "owned", "missing", "2026-10-11T00:00:00Z")).toBeNull();
    expect(catalogueRate({}, "owned", "exact", "2026-10-11T00:00:00Z")).toBeNull();

    let calls = 0;
    const cached = createUsageCatalogue(async () => {
      calls++;
      return Response.json(body);
    });
    await cached.refresh();
    const rates = await Promise.all(Array.from({ length: 8 }, () => cached.get("owned", "exact")));
    expect(calls).toBe(1);
    expect(rates.every((r) => r?.model === "exact")).toBe(true);
    const unavailable = createUsageCatalogue(async () => {
      calls++;
      return new Response(null, { status: 503 });
    });
    expect(await unavailable.get("owned", "exact")).toBeNull();
    expect(await unavailable.get("owned", "exact")).toBeNull();
    expect(calls).toBe(2);

    const release = Promise.withResolvers<Response>();
    let offlineCalls = 0;
    const offline = createUsageCatalogue(() => {
      offlineCalls++;
      return release.promise;
    });
    try {
      const answer = await Promise.race([
        Promise.resolve(offline.get("owned", "exact")),
        Bun.sleep(50).then(() => {
          throw new Error("Price lookup delayed inference");
        }),
      ]);
      expect(answer).toBeNull();
      expect(offlineCalls).toBe(1);
      release.resolve(Response.json(body));
      await offline.refresh();
      expect(offline.get("owned", "exact")?.tiers[0]?.input).toBe(2);
    } finally {
      release.resolve(new Response(null, { status: 503 }));
    }
  });

  test.each([
    ["plain", "plain"],
    ["a,b", '"a,b"'],
    ['say "hi"', '"say ""hi"""'],
    ["=SUM(A1:A2)", "'=SUM(A1:A2)"],
    ["+cmd|' /C calc'!A0", "'+cmd|' /C calc'!A0"],
    ["-1+1", "'-1+1"],
    ["@evil", "'@evil"],
    ["  =1+1", "'  =1+1"],
    ["\n=1+1", '"\'\n=1+1"'],
    [null, ""],
  ] as const)(
    "CSV cell escaping neutralizes formula injection and quotes %j",
    (input, expected) => {
      expect(escapeCsvCell(input)).toBe(expected);
    },
  );

  test.each([
    ["0", "0.00"],
    ["10000000", "0.01"],
    ["1234567890", "1.23456789"],
    ["500000000000", "500.00"],
  ] as const)("formats nano-USD %s accurately as %s", (nano, expected) => {
    expect(formatNanoUsdDecimal(nano)).toBe(expected);
  });

  test("serializeCsv and buildAvailableMonths produce deterministic output", () => {
    expect(serializeCsv(["name", "formula"], [["Alice, Inc", "=1+1"]])).toBe(
      'name,formula\r\n"Alice, Inc",\'=1+1\r\n',
    );
    expect(buildAvailableMonths("2026-02", 4)).toEqual([
      "2026-02",
      "2026-01",
      "2025-12",
      "2025-11",
    ]);
  });
});
