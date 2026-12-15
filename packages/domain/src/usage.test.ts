import { describe, expect, test } from "bun:test";
import * as U from "./usage";

const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  s.safeParse(v).success;
const defPol = (o: Partial<U.ExecutionPolicy> = {}) => ({ ...U.defaultExecutionPolicy(), ...o });

describe("domain usage & 2-scope execution policy", () => {
  test("2-scope effectiveExecutionPolicy, tighterExecutionPolicy, and legacy JSONB migration", () => {
    const kabiro = defPol({ cpuMilli: 4000, memoryMiB: 8192, sandboxes: 5 });
    const tighter = defPol({ cpuMilli: 2000, memoryMiB: 4096, sandboxes: 3 });

    expect(U.tighterExecutionPolicy(kabiro, tighter)).toBe(true);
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
        spendingUSD: 42,
        codingUSD: 42,
        finishPercent: 15,
        defaultUserUSD: 10,
        computeTier: "medium",
      }),
    ).toEqual({
      ...U.defaultExecutionPolicy(),
      computeTier: "medium",
    });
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
});
