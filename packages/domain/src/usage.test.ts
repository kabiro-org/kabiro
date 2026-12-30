import { expect, test } from "bun:test";
import * as P from "./pricing";
import * as U from "./usage";

const defPol = (o: Partial<U.ExecutionPolicy> = {}) => ({ ...U.defaultExecutionPolicy(), ...o });

test.each([
  [undefined, true],
  [0, true],
  [2, true],
  [-1, false],
  [1.5, false],
  [null, false],
  ["2", false],
] as const)("policy expectedVersion schema %s", (expectedVersion, valid) => {
  const parsed = U.executionPolicyCommand.safeParse({ expectedVersion, policy: {} });
  expect(parsed.success).toBe(valid);
  if (parsed.success) expect<unknown>(parsed.data.expectedVersion).toBe(expectedVersion);
});

test.each([
  ["workspace", 8000, 24576],
  ["browser", 4000, 6144],
  ["preview", 3000, 4096],
] as const)("xlarge %s resources", (kind, cpuMilli, memoryMiB) => {
  expect(U.computeTierResources("xlarge", kind)).toEqual({ cpuMilli, memoryMiB });
  expect(U.parseStoredExecutionPolicy({ computeTier: "xlarge" }).computeTier).toBe("xlarge");
});

test.each([
  [null, null, null, true],
  [10, null, 10, true],
  [null, 20, 20, true],
  [10, 5, 5, true],
  [10, 20, 10, false],
] as const)("monthly token precedence %s / %s", (global, project, effective, tighter) => {
  const a = defPol({ monthlyTokens: global });
  const b = defPol({ monthlyTokens: project });
  expect(U.effectiveExecutionPolicy(a, b).monthlyTokens).toBe(effective);
  expect(U.tighterExecutionPolicy(a, b)).toBe(tighter);
});

test.each([
  [undefined, true],
  [null, true],
  [1, true],
  [100_000_000_000, true],
  [0, false],
  [-1, false],
  [1.5, false],
  [100_000_000_001, false],
] as const)("monthly token schema %s", (monthlyTokens, valid) => {
  expect(U.executionPolicyCommand.safeParse({ policy: { monthlyTokens } }).success).toBe(valid);
  expect(U.defaultExecutionPolicy().monthlyTokens).toBeNull();
});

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
    U.defaultExecutionPolicy().parallelBuilds,
    U.defaultExecutionPolicy().autoQueueLowBlastRadius,
    U.effectiveExecutionPolicy(
      defPol({ parallelBuilds: 4, autoQueueLowBlastRadius: false }),
      defPol({ parallelBuilds: 2, autoQueueLowBlastRadius: true }),
    ),
    U.tighterExecutionPolicy(
      defPol({ autoQueueLowBlastRadius: false }),
      defPol({ autoQueueLowBlastRadius: true }),
    ),
  ]).toEqual([
    true,
    false,
    3,
    true,
    defPol({ parallelBuilds: 2, autoQueueLowBlastRadius: false }),
    false,
  ]);
});

test.each([
  [
    "known anthropic sonnet with cache",
    "anthropic",
    "claude-sonnet-4-5-20250929",
    { input: 100_000, output: 10_000, cacheRead: 80_000 },
    undefined,
    undefined,
    234_000n,
  ],
  [
    "claude-opus-4-6 uses 5/25 rate",
    "anthropic",
    "claude-opus-4-6",
    { input: 1_000_000, output: 100_000, cacheRead: 0 },
    undefined,
    undefined,
    7_500_000n,
  ],
  [
    "claude-opus-4-1 uses 15/75 rate",
    "anthropic",
    "claude-opus-4-1",
    { input: 1_000_000, output: 100_000, cacheRead: 0 },
    undefined,
    undefined,
    22_500_000n,
  ],
  [
    "override takes precedence for air-gapped custom model",
    "custom",
    "custom-local-llm",
    { input: 1_000_000, output: 500_000, cacheRead: 0 },
    { "custom-local-llm": { input: 1, output: 2 } },
    undefined,
    2_000_000n,
  ],
  [
    "live provider-qualified catalog overrides bundled snapshot",
    "openai",
    "gpt-5.4",
    { input: 1_000_000, output: 0, cacheRead: 0 },
    undefined,
    { "openai/gpt-5.4": { input: 1.5, output: 10 } },
    1_500_000n,
  ],
  [
    "unknown model returns null (never $0.00)",
    "custom",
    "my-airgapped-vllm",
    { input: 50_000, output: 10_000, cacheRead: 0 },
    undefined,
    undefined,
    null,
  ],
] as const)(
  "estimateCostMicroUsd unified pricing: %s",
  (_label, provider, model, counters, overrides, liveCatalog, expected) => {
    expect(P.estimateCostMicroUsd(provider, model, counters, overrides, liveCatalog)).toBe(
      expected,
    );
  },
);

test.each([
  [
    "priced with duration",
    {
      costUsd: 0.42,
      durationMs: 192_000,
      inputTokens: 60_000,
      outputTokens: 24_000,
      cacheReadTokens: 10_000,
    },
    "~$0.42 · 3m 12s",
  ],
  [
    "sub-cent cost",
    {
      costUsd: 0.003,
      durationMs: 14_000,
      inputTokens: 1_000,
      outputTokens: 200,
      cacheReadTokens: 0,
    },
    "<$0.01 · 14s",
  ],
  [
    "unpriced honest fallback",
    {
      costUsd: null,
      durationMs: 192_000,
      inputTokens: 60_000,
      outputTokens: 24_000,
      cacheReadTokens: 0,
    },
    "3m 12s · 84.0k tok",
  ],
  [
    "empty receipt returns null",
    { costUsd: null, durationMs: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
    null,
  ],
] as const)("formatRunReceipt: %s", (_label, receipt, expected) => {
  expect(U.formatRunReceipt(receipt)).toBe(expected);
});

test.each([
  ["standard", "standard", "standard", true],
  ["standard", "human-approval", "human-approval", true],
  ["standard", "four-eyes", "four-eyes", true],
  ["human-approval", "standard", "human-approval", false],
  ["human-approval", "four-eyes", "four-eyes", true],
  ["four-eyes", "human-approval", "four-eyes", false],
] as const)("delivery policy precedence %s / %s", (kabiroPol, projectPol, effective, tighter) => {
  const a = defPol({ deliveryPolicy: kabiroPol });
  const b = defPol({ deliveryPolicy: projectPol });
  expect(U.effectiveExecutionPolicy(a, b).deliveryPolicy).toBe(effective);
  expect(U.tighterExecutionPolicy(a, b)).toBe(tighter);
});

test.each([
  [100, null, 100, true],
  [100, 50, 50, true],
  [100, 150, 100, false],
  [null, 25, 25, true],
] as const)("USD budget cap precedence %s / %s", (globalUsd, projectUsd, effectiveUsd, tighter) => {
  const a = defPol({ monthlyUsd: globalUsd, perRunUsd: globalUsd });
  const b = defPol({ monthlyUsd: projectUsd, perRunUsd: projectUsd });
  expect(U.effectiveExecutionPolicy(a, b).monthlyUsd).toBe(effectiveUsd);
  expect(U.effectiveExecutionPolicy(a, b).perRunUsd).toBe(effectiveUsd);
  expect(U.tighterExecutionPolicy(a, b)).toBe(tighter);
});

test.each([
  [
    "anthropic",
    "claude-sonnet-4-20250514",
    { input: 1_000_000, output: 100_000, cacheRead: 500_000 },
    3_150_000n,
  ],
  [
    "openai",
    "openai/gpt-5.4-mini",
    { input: 2_000_000, output: 500_000, cacheRead: 1_000_000 },
    1_300_000n,
  ],
  ["openai", "gpt-5.999-unreleased", { input: 1_000_000, output: 100_000, cacheRead: 0 }, null],
  ["anthropic", "openai/gpt-5.4-mini", { input: 1_000_000, output: 100_000, cacheRead: 0 }, null],
  ["custom", "custom-local-vllm-model", { input: 500_000, output: 100_000, cacheRead: 0 }, null],
] as const)("pricing estimate for %s / %s", (provider, model, counters, expectedMicroUsd) => {
  expect(P.estimateCostMicroUsd(provider, model, counters)).toBe(expectedMicroUsd);
});

test.each([
  [0.001, false],
  [0, false],
  [-5, false],
  [0.01, true],
  [25.5, true],
] as const)("usd budget cap validation %s -> %s", (cap, valid) => {
  expect(U.executionPolicyCommand.safeParse({ policy: { monthlyUsd: cap } }).success).toBe(valid);
  expect(U.executionPolicyCommand.safeParse({ policy: { perRunUsd: cap } }).success).toBe(valid);
});

test.each([
  [0n, "$0.00"],
  [5_000n, "<$0.01"],
  [420_000n, "$0.42"],
  [12_500_000n, "$12.50"],
] as const)("formatUsdFromMicroUsd %s", (microUsd, formatted) => {
  expect(P.formatUsdFromMicroUsd(microUsd)).toBe(formatted);
});
