import { describe, expect, test } from "bun:test";
import * as U from "./usage";

const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  s.safeParse(v).success;
const defPol = (o: Partial<U.ExecutionPolicy> = {}) => ({ ...U.defaultExecutionPolicy(), ...o });

describe("domain usage & 2-scope execution policy", () => {
  test("2-scope effectiveExecutionPolicy, tighterExecutionPolicy, and stored JSONB parsing", () => {
    const kabiro = defPol({ sandboxes: 5 });
    const tighter = defPol({ sandboxes: 3 });

    expect(U.tighterExecutionPolicy(kabiro, tighter)).toBe(true);
    expect(U.tighterExecutionPolicy(kabiro, defPol({ sandboxes: null }))).toBe(true);
    expect(U.tighterExecutionPolicy(kabiro, { ...tighter, sandboxes: 6 })).toBe(false);
    expect(
      U.tighterExecutionPolicy(defPol({ sandboxes: null }), defPol({ computeTier: "medium" })),
    ).toBe(true);

    expect(U.effectiveExecutionPolicy(kabiro, null)).toEqual(kabiro);
    expect(U.effectiveExecutionPolicy(kabiro, tighter)).toEqual(tighter);
    expect(
      U.effectiveExecutionPolicy(
        defPol({ egressHosts: ["a.example.com"] }),
        defPol({ egressHosts: ["b.example.com", "a.example.com"] }),
      ).egressHosts,
    ).toEqual(["a.example.com", "b.example.com"]);

    expect(U.parseStoredExecutionPolicy({ computeTier: "medium" })).toEqual({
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
  });
});
