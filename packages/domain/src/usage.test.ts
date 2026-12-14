import { describe, expect, test } from "bun:test";
import * as U from "./usage";

const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  s.safeParse(v).success;
const defPol = (o: Partial<U.ExecutionPolicy> = {}) => ({ ...U.defaultExecutionPolicy(), ...o });

describe("domain usage & 2-scope execution policy", () => {
  test.each<
    readonly [
      string,
      number | null,
      bigint,
      boolean,
      { allowed: boolean; warning: boolean; reason: "spending-budget-used" | null },
    ]
  >([
    ["uncapped", null, 5_000_000_000n, false, { allowed: true, warning: false, reason: null }],
    ["below warning", 1, 500_000_000n, false, { allowed: true, warning: false, reason: null }],
    ["at 80% warning", 1, 800_000_000n, false, { allowed: true, warning: true, reason: null }],
    [
      "at 100% cap",
      1,
      1_000_000_000n,
      false,
      { allowed: false, warning: true, reason: "spending-budget-used" },
    ],
    ["unknown spend does not block", 1, 0n, true, { allowed: true, warning: false, reason: null }],
  ])("spendingDecision: %s", (_label, capUSD, knownNanoUSD, unknown, expected) => {
    expect(U.spendingDecision({ capUSD, knownNanoUSD, unknown })).toEqual(expected);
  });

  test("2-scope effectiveExecutionPolicy, tighterExecutionPolicy, and legacy JSONB migration", () => {
    const kabiro = defPol({ spendingUSD: 100, cpuMilli: 4000, memoryMiB: 8192, sandboxes: 5 });
    const tighter = defPol({ spendingUSD: 50, cpuMilli: 2000, memoryMiB: 4096, sandboxes: 3 });

    expect(U.tighterExecutionPolicy(kabiro, tighter)).toBe(true);
    expect(U.tighterExecutionPolicy(kabiro, { ...tighter, spendingUSD: 150 })).toBe(false);
    expect(U.tighterExecutionPolicy(kabiro, { ...tighter, sandboxes: 6 })).toBe(false);
    expect(U.tighterExecutionPolicy(kabiro, { ...tighter, overcommitPercent: 200 })).toBe(false);
    expect(
      U.tighterExecutionPolicy(defPol({ memoryMiB: 4096 }), defPol({ computeTier: "medium" })),
    ).toBe(false);

    expect(U.effectiveExecutionPolicy(kabiro, null)).toEqual(kabiro);
    expect(U.effectiveExecutionPolicy(kabiro, tighter)).toEqual(tighter);
    expect(
      U.effectiveExecutionPolicy(
        defPol({ egressHosts: ["a.example.com"] }),
        defPol({ egressHosts: ["b.example.com", "a.example.com"] }),
      ).egressHosts,
    ).toEqual(["a.example.com", "b.example.com"]);

    expect(
      U.parseStoredExecutionPolicy({
        codingUSD: 42,
        finishPercent: 15,
        defaultUserUSD: 10,
        computeTier: "medium",
      }),
    ).toEqual({
      ...U.defaultExecutionPolicy(),
      spendingUSD: 42,
      computeTier: "medium",
    });
  });

  test.each([
    ["coding", true],
    ["research", true],
    ["wiki", true],
    ["learning", true],
    ["probe", false],
  ] as const)("isCappedUsagePurpose(%s) === %s", (purpose, expected) => {
    expect(U.isCappedUsagePurpose(purpose)).toBe(expected);
  });

  test.each([
    ["cdn.contentful.com", true],
    ["API.Example.COM", true],
    ["localhost", false],
    ["foo.cluster.local", false],
    ["127.0.0.1", false],
    ["*.example.com", false],
  ])("isAllowedEgressHostname(%s) === %s", (host, expected) => {
    expect(U.isAllowedEgressHostname(host)).toBe(expected);
  });

  test("usageMonth, executionPolicyCommand, compute tiers, and OOM step-up", () => {
    expect(ok(U.usageMonth, "2026-12")).toBe(true);
    expect(ok(U.usageMonth, "2026-13")).toBe(false);
    expect(
      ok(U.executionPolicyCommand, {
        commandID: crypto.randomUUID(),
        version: 0,
        policy: U.defaultExecutionPolicy(),
        timezone: "UTC",
      }),
    ).toBe(true);
    expect(
      ok(U.executionPolicyCommand, {
        commandID: crypto.randomUUID(),
        version: 0,
        policy: U.defaultExecutionPolicy(),
        timezone: "Mars/Olympus",
      }),
    ).toBe(false);

    expect(U.computeTierResources("small", "workspace")).toEqual({
      cpuMilli: 1000,
      memoryMiB: 1536,
    });
    expect(U.nextOomStepUp({ cpuMilli: 1000, memoryMiB: 1024 })).toEqual({
      cpuMilli: 1500,
      memoryMiB: 1536,
    });
    expect(U.nextOomStepUp({ cpuMilli: 3000, memoryMiB: 4096 })).toBeNull();
    expect(U.effectiveComputeReservation({ cpuMilli: 1500, memoryMiB: 1536 }, 150, true)).toEqual({
      cpuMilli: 1000,
      memoryMiB: 1024,
    });
    expect(U.effectiveComputeReservation({ cpuMilli: 1500, memoryMiB: 1536 }, 150, false)).toEqual({
      cpuMilli: 1500,
      memoryMiB: 1536,
    });
  });

  test("usageRate validation and estimateUsage calculation", () => {
    const rate = U.usageRate.parse({
      provider: "openai",
      model: "gpt-test",
      source: "catalogue",
      fetchedAt: "2026-12-01T00:00:00.000Z",
      tiers: [
        { above: 0, input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 },
        { above: 200_000, input: 2, output: 4, cacheRead: 1, cacheWrite: 2 },
      ],
    });
    expect(ok(U.usageRate, { ...rate, tiers: rate.tiers.toReversed() })).toBe(false);
    expect(
      U.estimateUsage(
        { input: 1_000, output: 500, cacheRead: 200, cacheWrite: 0, reasoning: 0 },
        rate,
      ),
    ).toEqual({
      nanoUSD: "2100000",
      knownNanoUSD: "2100000",
      complete: true,
    });
    expect(U.estimateUsage(U.unknownCounters(), rate)).toEqual({
      nanoUSD: null,
      knownNanoUSD: "0",
      complete: false,
    });
    expect(
      U.estimateUsage({ input: 10, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0 }, null),
    ).toEqual({
      nanoUSD: null,
      knownNanoUSD: "0",
      complete: false,
    });
  });
});
