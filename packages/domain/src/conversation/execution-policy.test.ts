import { expect, test } from "bun:test";
import {
  codingDecision,
  defaultExecutionPolicy,
  effectiveExecutionPolicy,
  executionPolicyCommand,
  tighterExecutionPolicy,
} from "./execution-policy";

test("unlimited defaults tolerate unknown costs; enabled budgets distinguish starts and finish reserve", () => {
  const policy = defaultExecutionPolicy();
  const decision = (spent: bigint, continuation = false, unknown = false) =>
    codingDecision({ policy, knownNanoUSD: spent, continuation, unknown });
  expect(decision(1000n, false, true).allowed).toBe(true);
  policy.codingUSD = 1;
  expect(decision(800000000n).warning).toBe(true);
  expect(decision(1000000000n).reason).toBe("coding-budget-used");
  expect(decision(1000000000n, true).allowed).toBe(true);
  expect(decision(1100000000n, true).reason).toBe("finish-reserve-used");
  expect(decision(0n, false, true).reason).toBe("accounting-incomplete");
});
test("Project restrictions can only tighten and timezone is validated", () => {
  const kabiro = { ...defaultExecutionPolicy(), codingUSD: 100, cpuMilli: 2000 };
  const project = { ...defaultExecutionPolicy(), codingUSD: 50, cpuMilli: 1000 };
  expect(tighterExecutionPolicy(kabiro, project)).toBe(true);
  expect(tighterExecutionPolicy(kabiro, { ...project, codingUSD: 200 })).toBe(false);
  expect(effectiveExecutionPolicy(kabiro, null)).toEqual(kabiro);
  expect(
    executionPolicyCommand.safeParse({
      commandID: crypto.randomUUID(),
      version: 0,
      policy: {},
      timezone: "invalid",
    }).success,
  ).toBe(false);
  expect(
    executionPolicyCommand.safeParse({
      commandID: crypto.randomUUID(),
      version: 0,
      policy: {},
      timezone: "",
    }).success,
  ).toBe(false);
  expect(
    executionPolicyCommand.safeParse({
      commandID: crypto.randomUUID(),
      version: 0,
      policy: {},
    }).success,
  ).toBe(true);
  expect(
    executionPolicyCommand.safeParse({
      commandID: crypto.randomUUID(),
      version: 0,
      policy: {},
      timezone: "UTC",
    }).success,
  ).toBe(true);
});
