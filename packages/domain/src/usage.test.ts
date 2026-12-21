import { expect, test } from "bun:test";
import * as U from "./usage";

const defPol = (o: Partial<U.ExecutionPolicy> = {}) => ({ ...U.defaultExecutionPolicy(), ...o });

test("execution policy precedence, egress hostname filtering, and timezone validation", () => {
  const [kabiro, tighter] = [defPol({ sandboxes: 5 }), defPol({ sandboxes: 3 })];
  expect([
    U.tighterExecutionPolicy(kabiro, tighter),
    U.tighterExecutionPolicy(kabiro, defPol({ sandboxes: null })),
    U.tighterExecutionPolicy(kabiro, { ...tighter, sandboxes: 6 }),
    U.effectiveExecutionPolicy(kabiro, tighter),
    U.effectiveExecutionPolicy(
      defPol({ egressHosts: ["a.example.com"] }),
      defPol({ egressHosts: ["b.example.com", "a.example.com"] }),
    ).egressHosts,
  ]).toEqual([true, true, false, tighter, ["a.example.com", "b.example.com"]]);

  for (const [host, want] of [
    ["cdn.contentful.com", true],
    ["API.Example.COM", true],
    ["localhost", false],
    ["foo.cluster.local", false],
    ["127.0.0.1", false],
    ["*.example.com", false],
  ] as const)
    expect(U.isAllowedEgressHostname(host)).toBe(want);

  expect([
    U.executionPolicyCommand.safeParse({ policy: defPol(), timezone: "UTC" }).success,
    U.executionPolicyCommand.safeParse({ policy: defPol(), timezone: "Mars/Olympus" }).success,
  ]).toEqual([true, false]);
});
