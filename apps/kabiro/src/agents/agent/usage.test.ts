import { expect, test } from "bun:test";
import { observeProjectUsage } from "../orchestrator/adapter";
import { observeOpenCodeUsage } from "./opencode-helpers";
import { createUsageObservations } from "./turn-observation";

const tok = { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 0 } };
const usr = (id: string) => ({ id, type: "user", time: { created: 1 } });
const asst = (id: string, tokens: unknown = tok) => ({
  id,
  type: "assistant",
  time: { created: 2, completed: 3 },
  tokens,
});
const step = (usage: unknown) => ({ usage: { raw: { raw: usage } } });
const pick = (u: ReturnType<typeof observeOpenCodeUsage>) => [
  u.source,
  u.coverage,
  u.inputTokens,
  u.outputTokens,
  u.reasoningTokens,
  u.cacheReadTokens,
  u.cacheWriteTokens,
];

test("OpenCode usage scopes to exact input interval and rejects missing/zero/invalid/unfinished", () => {
  const msgs = [asst("new"), usr("new-in"), asst("a"), asst("b"), usr("old-in"), asst("prev")];
  expect(pick(observeOpenCodeUsage(msgs, "old-in"))).toEqual([
    "opencode-provider",
    "complete",
    20,
    10,
    4,
    6,
    0,
  ]);
  expect(observeOpenCodeUsage(msgs, "new-in").inputTokens).toBe(10);
  expect(pick(observeOpenCodeUsage(msgs, "outside")).slice(0, 4)).toEqual([
    "unavailable",
    "unavailable",
    null,
    null,
  ]);
  const missing = { id: "m", type: "assistant", time: { created: 2, completed: 3 } };
  const bad = [
    missing,
    asst("z", { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }),
    asst("neg", { ...tok, input: -1 }),
    { ...asst("run"), time: { created: 2 } },
  ];
  for (const m of bad) expect(observeOpenCodeUsage([m, usr("in")], "in").inputTokens).toBeNull();
  const partial = observeOpenCodeUsage([asst("ok"), missing, usr("in")], "in");
  expect([partial.coverage, partial.inputTokens]).toEqual(["partial", 10]);
});

test.each([
  [
    "multi-step sum",
    [
      step({ prompt_tokens: 12, completion_tokens: 4 }),
      step({ prompt_tokens: 3, completion_tokens: 2 }),
    ],
    ["mastra-provider", "complete", 15, 6, null, null, null],
  ],
  [
    "partial step",
    [step({ prompt_tokens: 10, completion_tokens: 2 }), step({})],
    ["mastra-provider", "partial", null, null, null, null, null],
  ],
  [
    "Responses details",
    [
      step({
        input_tokens: 20,
        output_tokens: 10,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 2 },
      }),
    ],
    ["mastra-provider", "complete", 20, 10, 2, 0, null],
  ],
  [
    "ignores SDK zeros when raw omits",
    [
      {
        usage: {
          inputTokens: 12,
          outputTokens: 0,
          reasoningTokens: 0,
          cachedInputTokens: 0,
          raw: { raw: { prompt_tokens: 12 } },
        },
      },
    ],
    ["mastra-provider", "complete", 12, null, null, null, null],
  ],
  [
    "retains explicit raw zeros",
    [
      step({
        prompt_tokens: 12,
        completion_tokens: 0,
        prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        completion_tokens_details: { reasoning_tokens: 0 },
      }),
    ],
    ["mastra-provider", "complete", 12, 0, 0, 0, 0],
  ],
] as const)("observeProjectUsage: %s", (_name, steps, exp) => {
  expect(pick(observeProjectUsage([...steps]))).toEqual([...exp]);
});

test("Mastra unavailable usage and bounded expiring observations", () => {
  for (const raw of [
    {},
    { prompt_tokens: 0, completion_tokens: 0 },
    { prompt_tokens: Number.NaN, completion_tokens: 1 },
    { prompt_tokens: -1, completion_tokens: 1 },
  ]) {
    const u = observeProjectUsage([step(raw)]);
    expect([u.source, u.inputTokens]).toEqual(["unavailable", null]);
  }
  let now = 0;
  const obs = createUsageObservations(() => now);
  const usage = observeProjectUsage([step({ prompt_tokens: 3, completion_tokens: 2 })]);
  for (let i = 0; i < 129; i++) obs.record(String(i), usage);
  expect([
    obs.get("0").inputTokens,
    obs.get("128").inputTokens,
    createUsageObservations().get("128").inputTokens,
  ]).toEqual([null, 3, null]);
  now = 30 * 60_000;
  expect(obs.get("128").inputTokens).toBeNull();
});
