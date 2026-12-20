import { expect, test } from "bun:test";
import * as U from "./usage";

const ok = (s: { safeParse(v: unknown): { success: boolean } }, v: unknown) =>
  s.safeParse(v).success;
const defPol = (o: Partial<U.ExecutionPolicy> = {}) => ({ ...U.defaultExecutionPolicy(), ...o });

test("2-scope execution policy, egress hostnames, usageMonth, and compute tiers", () => {
  const [kabiro, tighter] = [defPol({ sandboxes: 5 }), defPol({ sandboxes: 3 })];
  expect([
    U.tighterExecutionPolicy(kabiro, tighter),
    U.tighterExecutionPolicy(kabiro, defPol({ sandboxes: null })),
    U.tighterExecutionPolicy(kabiro, { ...tighter, sandboxes: 6 }),
    U.tighterExecutionPolicy(defPol({ sandboxes: null }), defPol({ computeTier: "medium" })),
    U.effectiveExecutionPolicy(kabiro, null),
    U.effectiveExecutionPolicy(kabiro, tighter),
    U.effectiveExecutionPolicy(
      defPol({ egressHosts: ["a.example.com"] }),
      defPol({ egressHosts: ["b.example.com", "a.example.com"] }),
    ).egressHosts,
    U.parseStoredExecutionPolicy({ computeTier: "medium" }),
    U.computeTierResources("small", "workspace"),
  ]).toEqual([
    true,
    true,
    false,
    true,
    kabiro,
    tighter,
    ["a.example.com", "b.example.com"],
    { ...U.defaultExecutionPolicy(), computeTier: "medium" },
    { cpuMilli: 1000, memoryMiB: 1536 },
  ]);

  for (const [host, want] of [
    ["cdn.contentful.com", true],
    ["API.Example.COM", true],
    ["localhost", false],
    ["foo.cluster.local", false],
    ["127.0.0.1", false],
    ["*.example.com", false],
  ] as const)
    expect(U.isAllowedEgressHostname(host)).toBe(want);

  const cmd = (timezone: string) =>
    ok(U.executionPolicyCommand, {
      commandID: crypto.randomUUID(),
      version: 0,
      policy: U.defaultExecutionPolicy(),
      timezone,
    });
  expect([
    ok(U.usageMonth, "2026-12"),
    ok(U.usageMonth, "2026-13"),
    cmd("UTC"),
    cmd("Mars/Olympus"),
  ]).toEqual([true, false, true, false]);
});
