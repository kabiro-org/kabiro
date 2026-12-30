import { describe, expect, test } from "bun:test";
import { createModelUsage, extractRelayUsage, recordRelayUsage, type UsageEntry } from "./journal";
import { activeSandboxesIn, admitTokenUsageIn, TokenQuotaError, monthLocalBounds } from "./policy";

test.each([
  [null, null, "0", "0", false, 0],
  [100, null, "99", "10", false, 2],
  [100, null, "100", "10", true, 2],
  [null, 50, "0", "50", true, 1],
  [100, 50, "90", "49", false, 2],
  [100, 50, "90", "51", true, 2],
] as const)(
  "token admission global %s project %s",
  async (globalCap, projectCap, globalUsed, projectUsed, blocked, extra) => {
    let selects = 0;
    let totals = 0;
    const db = {
      select: (columns: Record<string, unknown>) => {
        selects++;
        const isTotal = "tokens" in columns;
        const isGlobal = "payload" in columns;
        return {
          from: () => ({
            where: async () => {
              if (isTotal) {
                totals++;
                return [{ tokens: globalCap !== null && totals === 1 ? globalUsed : projectUsed }];
              }
              return isGlobal
                ? [{ payload: { policy: { monthlyTokens: globalCap }, timezone: "Europe/Berlin" } }]
                : [{ executionPolicy: { policy: { monthlyTokens: projectCap } } }];
            },
          }),
        };
      },
    } as unknown as Parameters<typeof admitTokenUsageIn>[0];
    if (blocked)
      await expect(admitTokenUsageIn(db, "project")).rejects.toBeInstanceOf(TokenQuotaError);
    else await admitTokenUsageIn(db, "project");
    expect(selects).toBe(2 + extra);
  },
);

test.each([
  [
    "monthly_usd_quota",
    { monthlyUsd: 10 },
    { tokens: "0", costMicroUsd: "10000000" },
    null,
    undefined,
    true,
  ],
  [
    "monthly_usd_quota",
    { monthlyUsd: 10 },
    { tokens: "0", costMicroUsd: "9999999" },
    null,
    undefined,
    false,
  ],
  [
    "run_usd_cap",
    { perRunUsd: 2 },
    { tokens: "0", costMicroUsd: "2000000" },
    "run-1",
    undefined,
    true,
  ],
  [
    "run_usd_cap",
    { perRunUsd: 2 },
    { tokens: "0", costMicroUsd: "1500000" },
    "run-1",
    undefined,
    false,
  ],
  [
    "run_token_cap",
    { perRunTokens: 500 },
    { tokens: "500", costMicroUsd: "0" },
    "run-2",
    undefined,
    true,
  ],
  [
    "run_token_cap",
    { perRunTokens: 500 },
    { tokens: "499", costMicroUsd: "0" },
    "run-2",
    undefined,
    false,
  ],
  [
    "unpriced_usd_cap",
    { monthlyUsd: 10 },
    { tokens: "0", costMicroUsd: "0" },
    null,
    { provider: "openai", model: "custom-local-vllm" },
    true,
  ],
  [
    "unpriced_usd_cap",
    { monthlyUsd: 10, monthlyTokens: 1_000_000 },
    { tokens: "10", costMicroUsd: "0" },
    null,
    { provider: "openai", model: "custom-local-vllm" },
    false,
  ],
  [
    "unpriced_usd_cap",
    { monthlyUsd: 10, modelPriceOverrides: { "custom-local-vllm": { input: 1, output: 2 } } },
    { tokens: "10", costMicroUsd: "0" },
    null,
    { provider: "custom", model: "custom-local-vllm" },
    false,
  ],
] as const)(
  "budget cap enforcement %s blocked=%s",
  async (expectedCode, policyPatch, usageRow, runID, modelCtx, blocked) => {
    const db = {
      select: (columns: Record<string, unknown>) => {
        const isTotal = "tokens" in columns;
        const isGlobal = "payload" in columns;
        return {
          from: () => ({
            where: async () => {
              if (isTotal) return [usageRow];
              return isGlobal
                ? [{ payload: { policy: policyPatch, timezone: "UTC" } }]
                : [{ executionPolicy: null }];
            },
          }),
        };
      },
    } as unknown as Parameters<typeof admitTokenUsageIn>[0];
    const opts = { ...(runID ? { runID } : {}), ...(modelCtx ?? {}) };
    if (blocked) {
      let caught: unknown;
      try {
        await admitTokenUsageIn(db, "project", Object.keys(opts).length ? opts : undefined);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(TokenQuotaError);
      expect((caught as TokenQuotaError).quotaCode).toBe(expectedCode);
    } else {
      await admitTokenUsageIn(db, "project", Object.keys(opts).length ? opts : undefined);
    }
  },
);

test.each([
  ["project", true, "system", "system"],
  ["project", true, "project", "project"],
  ["project", false, "system", "project"],
  ["project", false, "personal", "project"],
  [undefined, true, "project", "system"],
] as const)(
  "Usage reads router scope %s/%s/%s with role normalization",
  async (projectID, manager, scope, expected) => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--conditions=development",
        "--conditions=browser",
        "--no-env-file",
        "-e",
        `
    import assert from "node:assert/strict";
    import { mock } from "bun:test";
    import { createRoot, createSignal, flush } from "solid-js";
    mock.module("@solidjs/web/jsx-dev-runtime", () => ({ jsxDEV() {}, Fragment() {} }));
    mock.module("@solidjs/web/jsx-runtime", () => ({ jsx() {}, jsxs() {}, Fragment() {} }));
    mock.module(${JSON.stringify(new URL("../../app/ui/select.tsx", import.meta.url).pathname)}, () => ({ ChoiceSelect() {} }));
    mock.module(${JSON.stringify(new URL("../../app/ui/input.tsx", import.meta.url).pathname)}, () => ({ Input() {} }));
    const scopes = [];
    mock.module(${JSON.stringify(new URL("../../app/realtime/reads.ts", import.meta.url).pathname)}, () => ({ SYSTEM_SCOPE_PROJECT_ID: "system", createAsyncRead(spec) {
      scopes.push(spec.scope); return { data: () => undefined, error: () => "", loading: () => false, mutate() {}, reload: async () => {} };
    } }));
    const { UsageSettings, resolveUsageSettingsScope } = await import(${JSON.stringify(new URL("./settings.tsx", import.meta.url).pathname)});
    assert.equal(resolveUsageSettingsScope(${JSON.stringify(projectID)}, ${JSON.stringify(scope)}, ${manager}), ${JSON.stringify(expected)});
    let setScope;
    const dispose = createRoot(end => {
      const [scope, ss] = createSignal(${JSON.stringify(scope)}); setScope = ss;
      UsageSettings({ projectID: ${JSON.stringify(projectID)}, systemManager: ${manager}, get scope() { return scope(); }, onScopeChange: ss }); return end;
    }); flush();
    assert.equal(scopes[1]().projectID, ${JSON.stringify(expected === "project" ? projectID : null)});
    setScope("project"); flush(); assert.equal(scopes[1]().projectID, ${JSON.stringify(projectID ?? null)});
    setScope("system"); flush(); assert.equal(scopes[1]().projectID, ${JSON.stringify(manager ? null : (projectID ?? null))}); dispose();
  `,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  },
);

test.each([
  "ACTOR_STATE_RUNNING",
  "ACTOR_STATE_RESUMING",
  "ACTOR_STATE_SUSPENDING",
  "ACTOR_STATE_SUSPENDED",
])("native inventory includes Browser actors in %s", async (state) => {
  const sql = {
    selectDistinct: () => ({ from: () => ({ where: async () => [{ atespace: "project" }] }) }),
  } as unknown as Parameters<typeof activeSandboxesIn>[0];
  const calls: string[] = [];
  const count = await activeSandboxesIn(sql, "project", {
    listActors: async (atespace) => {
      calls.push(atespace);
      return [
        { metadata: { name: "browser-0123456789abcdef0123456789abcdef" }, status: { state } },
      ] as Awaited<ReturnType<NonNullable<Parameters<typeof activeSandboxesIn>[2]>["listActors"]>>;
    },
  });
  expect(count).toBe(state === "ACTOR_STATE_SUSPENDED" ? 0 : 1);
  expect(calls).toEqual(["project"]);
});

describe("Relay usage extraction & recording", () => {
  test.each(["2026-12-31T23:59:00Z", "2027-01-01T00:01:00Z"])(
    "relay request records its own model and billing timestamp %s",
    async (timestamp) => {
      const values: Record<string, unknown>[] = [];
      const db = {
        insert: () => ({
          values: async (value: Record<string, unknown>) => {
            values.push(value);
          },
        }),
        execute: async () => [],
      };
      await recordRelayUsage(
        { db } as never,
        {
          id: "relay:request",
          projectID: "project",
          userID: "user",
          purpose: "coding",
          provider: "anthropic",
          model: "fast",
          createdAt: new Date(timestamp),
        },
        { input: 10, output: 5 },
      );
      expect(values[0]).toMatchObject({
        provider: "anthropic",
        model: "fast",
        projectId: "project",
        userId: "user",
        inputTokens: 10n,
        outputTokens: 5n,
        createdAt: new Date(timestamp),
      });
    },
  );
  test.each([
    [
      "openai chat/completions SSE",
      "openai",
      [
        'data: {"choices":[{"delta":{"content":"hi"}}]}',
        'data: {"usage":{"prompt_tokens":120,"completion_tokens":40,"prompt_tokens_details":{"cached_tokens":20},"completion_tokens_details":{"reasoning_tokens":10}}}',
        "data: [DONE]",
      ].join("\n\n"),
      { input: 120, output: 40, cacheRead: 20 },
    ],
    [
      "openai responses SSE",
      "openai",
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":150,"output_tokens":50,"input_tokens_details":{"cached_tokens":30},"output_tokens_details":{"reasoning_tokens":15}}}}\n\n',
      { input: 150, output: 50, cacheRead: 30 },
    ],
    [
      "anthropic messages SSE merges message_start and message_delta",
      "anthropic",
      [
        'data: {"type":"message_start","message":{"usage":{"input_tokens":110,"output_tokens":1,"cache_read_input_tokens":30,"cache_creation_input_tokens":12}}}',
        'data: {"type":"message_delta","usage":{"output_tokens":48}}',
        'data: {"type":"message_stop"}',
      ].join("\n\n"),
      { input: 152, output: 48, cacheRead: 30 },
    ],
    [
      "google usageMetadata JSON",
      "google",
      JSON.stringify({
        usageMetadata: {
          promptTokenCount: 200,
          candidatesTokenCount: 35,
          thoughtsTokenCount: 15,
          cachedContentTokenCount: 50,
        },
      }),
      { input: 200, output: 50, cacheRead: 50 },
    ],
    [
      "anthropic messages SSE sums cache tokens even with openai fallback provider",
      "openai",
      [
        'data: {"type":"message_start","message":{"usage":{"input_tokens":110,"output_tokens":1,"cache_read_input_tokens":30,"cache_creation_input_tokens":12}}}',
        'data: {"type":"message_delta","usage":{"output_tokens":48}}',
        'data: {"type":"message_stop"}',
      ].join("\n\n"),
      { input: 152, output: 48, cacheRead: 30 },
    ],
    [
      "truncated oversized OpenAI responses tail extracts trailing usage",
      "openai",
      `${"x".repeat(400)}","usage":{"input_tokens":200,"output_tokens":60,"input_tokens_details":{"cached_tokens":40},"output_tokens_details":{"reasoning_tokens":20}}}}`,
      { input: 200, output: 60, cacheRead: 40 },
    ],
    [
      "50+ Google Gemini SSE chunks retain final cumulative usageMetadata",
      "google",
      Array.from(
        { length: 50 },
        (_, i) =>
          `data: {"usageMetadata":{"promptTokenCount":200,"candidatesTokenCount":${i + 1},"thoughtsTokenCount":5,"cachedContentTokenCount":50}}`,
      ).join("\n\n"),
      { input: 200, output: 55, cacheRead: 50 },
    ],
    ["empty or non-usage payload returns null", "openai", "data: [DONE]\n\n", null],
  ] as const)("extractRelayUsage (%s)", (_label, provider, raw, expected) => {
    expect(extractRelayUsage(raw, provider)).toEqual(expected);
  });

  test("recordRelayUsage issues an atomic increment update on usage_operation", async () => {
    const updates: Array<{ set: Record<string, unknown>; where: unknown }> = [];
    const db = {
      update: () => ({
        set: (set: Record<string, unknown>) => ({
          where: (where: unknown) => {
            updates.push({ set, where });
            return { returning: async () => [] };
          },
        }),
      }),
    };
    await recordRelayUsage({ db } as never, "turn:1", {
      input: 125,
      output: 40,
      cacheRead: 30,
    });
    expect(updates).toHaveLength(1);
    expect(Object.keys(updates[0]?.set ?? {}).sort()).toEqual([
      "cacheReadTokens",
      "inputTokens",
      "outputTokens",
    ]);
  });
});

describe("AI SDK usage sink & month bounds", () => {
  test("records provider counters, settles unobserved failures, and computes month bounds", async () => {
    const entries: UsageEntry[] = [];
    let settled = 0;
    const sink = {
      begin: async () => {},
      record: async (e: UsageEntry) => void entries.push(e),
      settle: async () => {
        settled++;
      },
    };

    const anthropic = createModelUsage(sink, "anthropic");
    await anthropic.begin();
    await anthropic.onStepFinish({
      finishReason: "stop",
      usage: {
        raw: {
          input_tokens: 120,
          output_tokens: 45,
          cache_read_input_tokens: 30,
          cache_creation_input_tokens: 10,
          output_tokens_details: { thinking_tokens: 15 },
        },
      } as never,
    });
    await anthropic.finish();
    await anthropic.finish();
    expect([entries[0]?.counters, settled]).toEqual([{ input: 160, output: 45, cacheRead: 30 }, 1]);

    const failed = createModelUsage(sink, "openai");
    await failed.begin();
    await failed.finish();
    expect([entries.length, settled]).toEqual([1, 2]);

    expect(monthLocalBounds("2026-12")).toEqual({
      startLocal: "2026-12-01 00:00:00",
      endLocal: "2027-01-01 00:00:00",
    });
  });
});
