import { expect, test } from "bun:test";
import * as U from "./usage";

const defPol = (o: Partial<U.ExecutionPolicy> = {}) => ({ ...U.defaultExecutionPolicy(), ...o });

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
    "known anthropic model with cache",
    [
      {
        model: "claude-sonnet-4-5-20250929",
        inputTokens: 100_000,
        outputTokens: 10_000,
        cacheReadTokens: 80_000,
      },
    ],
    undefined,
    0.234,
  ],
  [
    "override takes precedence",
    [
      {
        model: "custom-local-llm",
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        cacheReadTokens: 0,
      },
    ],
    { "custom-local-llm": { input: 1, output: 2 } },
    2,
  ],
  [
    "unknown model returns null (never $0.00)",
    [{ model: "my-airgapped-vllm", inputTokens: 50_000, outputTokens: 10_000, cacheReadTokens: 0 }],
    undefined,
    null,
  ],
] as const)("estimateUsageCostUsd: %s", (_label, rows, overrides, expected) => {
  expect(U.estimateUsageCostUsd(rows, U.BUNDLED_MODEL_PRICES, overrides)).toBe(expected);
});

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
