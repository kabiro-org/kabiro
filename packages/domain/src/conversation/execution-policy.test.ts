import { expect, test } from "bun:test";
import {
  codingDecision,
  computeTierResources,
  defaultExecutionPolicy,
  effectiveComputeReservation,
  effectiveExecutionPolicy,
  executionPolicyCommand,
  nextOomStepUp,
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

test.each([
  { tier: "small" as const, kind: "workspace" as const, cpuMilli: 1500, memoryMiB: 3072 },
  { tier: "medium" as const, kind: "workspace" as const, cpuMilli: 2500, memoryMiB: 6144 },
  { tier: "large" as const, kind: "workspace" as const, cpuMilli: 4000, memoryMiB: 12288 },
  { tier: "small" as const, kind: "browser" as const, cpuMilli: 1500, memoryMiB: 1536 },
  { tier: "medium" as const, kind: "preview" as const, cpuMilli: 1500, memoryMiB: 1536 },
  { tier: "large" as const, kind: "browser" as const, cpuMilli: 3000, memoryMiB: 4096 },
])(
  "compute tier $tier ($kind) resolves deterministic resources",
  ({ tier, kind, cpuMilli, memoryMiB }) => {
    expect(computeTierResources(tier, kind)).toEqual({ cpuMilli, memoryMiB });
  },
);

test("OOM auto-step-up escalates cleanly along the ladder and respects ceilings", () => {
  expect(nextOomStepUp({ cpuMilli: 1000, memoryMiB: 1024 })).toEqual({
    cpuMilli: 1500,
    memoryMiB: 1536,
  });
  expect(nextOomStepUp({ cpuMilli: 1500, memoryMiB: 1536 })).toEqual({
    cpuMilli: 2000,
    memoryMiB: 2048,
  });
  expect(nextOomStepUp({ cpuMilli: 2000, memoryMiB: 2048 })).toEqual({
    cpuMilli: 2500,
    memoryMiB: 3072,
  });
  expect(nextOomStepUp({ cpuMilli: 2500, memoryMiB: 3072 })).toEqual({
    cpuMilli: 3000,
    memoryMiB: 4096,
  });
  expect(nextOomStepUp({ cpuMilli: 3000, memoryMiB: 4096 })).toBeNull();
  // Ceiling clamps step-up and stops once ceiling is reached
  expect(
    nextOomStepUp({ cpuMilli: 1000, memoryMiB: 1024 }, { cpuMilli: 1500, memoryMiB: 1280 }),
  ).toEqual({ cpuMilli: 1500, memoryMiB: 1280 });
  expect(
    nextOomStepUp({ cpuMilli: 1500, memoryMiB: 1536 }, { cpuMilli: 1500, memoryMiB: 1536 }),
  ).toBeNull();
});

test("burst overcommit scales burstable reservations while keeping workspaces and strict mode 1:1", () => {
  const limits = { cpuMilli: 1000, memoryMiB: 1024 };
  expect(effectiveComputeReservation(limits, 100, true)).toEqual(limits);
  expect(effectiveComputeReservation(limits, 200, false)).toEqual(limits);
  expect(effectiveComputeReservation(limits, 200, true)).toEqual({ cpuMilli: 500, memoryMiB: 512 });
  expect(effectiveComputeReservation(limits, 150, true)).toEqual({ cpuMilli: 667, memoryMiB: 683 });
  const kabiro = { ...defaultExecutionPolicy(), cpuMilli: 3000, overcommitPercent: 150 };
  expect(
    tighterExecutionPolicy(kabiro, { ...defaultExecutionPolicy(), computeTier: "medium" }),
  ).toBe(true);
  expect(
    tighterExecutionPolicy(kabiro, { ...defaultExecutionPolicy(), computeTier: "large" }),
  ).toBe(false);
  expect(
    tighterExecutionPolicy(kabiro, { ...defaultExecutionPolicy(), overcommitPercent: 200 }),
  ).toBe(false);
  expect(
    effectiveExecutionPolicy(kabiro, {
      ...defaultExecutionPolicy(),
      computeTier: "medium",
      overcommitPercent: 120,
    }),
  ).toMatchObject({ computeTier: "medium", overcommitPercent: 120 });
});
