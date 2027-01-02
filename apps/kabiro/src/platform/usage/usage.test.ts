import { describe, expect, test } from "bun:test";
import { usagePeriodTotal } from "#db/schema";
import {
  observeWorkspaceCompute,
  observeWorkspaceComputes,
  type WorkspaceActorRow,
} from "../../coding/runtime/actor-lifecycle";
import {
  createModelUsage,
  extractRelayUsage,
  recordRelayUsage,
  type UsageEntry,
  usageMonthPeriodKey,
} from "./journal";
import {
  admitTokenUsageIn,
  ComputeCapacityError,
  createUsagePolicy,
  monthLocalBounds,
  reserveComputeSlot,
  resetComputeLedgerForTests,
  reserveTokenUsageIn,
  syncProjectActors,
  trackActiveActor,
  TokenQuotaError,
  untrackActiveActor,
} from "./policy";

test.each([0, 1, 3])(
  "stale policy version %s cannot downgrade four-eyes governance",
  async (expectedVersion) => {
    let writes = 0;
    const db = {
      select: (columns: Record<string, unknown>) => ({
        from: () => ({
          where: async () =>
            "payload" in columns
              ? [{ payload: { version: 2, policy: { deliveryPolicy: "four-eyes" } } }]
              : [{ disabledAt: null, administratorSince: new Date() }],
        }),
      }),
      insert: () => {
        writes++;
        throw new Error("stale policy must not write");
      },
    };
    const policy = createUsagePolicy({
      db: { transaction: async (fn: (tx: unknown) => unknown) => fn(db) },
    } as never);
    await expect(
      policy.set("admin", null, { expectedVersion, policy: { deliveryPolicy: "standard" } }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(writes).toBe(0);
  },
);

function admissionDatabase(
  global: Record<string, unknown>,
  project: Record<string, unknown> = {},
  costMicroUsd = "0",
) {
  return {
    select: (columns: Record<string, unknown>) => ({
      from: () => ({
        where: async () =>
          "tokens" in columns
            ? [{ tokens: "0", costMicroUsd }]
            : "payload" in columns
              ? [{ payload: { policy: global } }]
              : [{ executionPolicy: { policy: project } }],
      }),
    }),
  } as unknown as Parameters<typeof reserveTokenUsageIn>[0];
}

test.each([
  ["global tokens", { monthlyTokens: 1 }, {}, undefined],
  ["project tokens", {}, { monthlyTokens: 1 }, undefined],
  ["run tokens", { perRunTokens: 1 }, {}, "run"],
  ["global USD", { monthlyUsd: 0.01 }, {}, undefined],
  ["project USD", {}, { monthlyUsd: 0.01 }, undefined],
  ["run USD", { perRunUsd: 0.01 }, {}, "run"],
] as const)(
  "in-flight %s reservation holds the last allowance until release",
  async (_label, global, project, runID) => {
    const db = admissionDatabase(global, project, _label.includes("USD") ? "9999" : "0");
    const options = { runID, provider: "openai", model: "gpt-5-nano", estimatedInputTokens: 1 };
    const outcomes = await Promise.allSettled([
      reserveTokenUsageIn(db, "project", options),
      reserveTokenUsageIn(db, "project", options),
    ]);
    const winner = outcomes.find((result) => result.status === "fulfilled");
    expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find((result) => result.status === "rejected")?.reason).toBeInstanceOf(
      TokenQuotaError,
    );
    try {
      await expect(admitTokenUsageIn(db, "project", options)).rejects.toBeInstanceOf(
        TokenQuotaError,
      );
    } finally {
      if (winner?.status === "fulfilled") {
        winner.value.release();
        winner.value.release();
      }
    }
    const next = await reserveTokenUsageIn(db, "project", options);
    next.release();
  },
);

test.each(["global", "project"] as const)(
  "competing %s compute admissions cannot oversubscribe the last slot",
  async (scope) => {
    resetComputeLedgerForTests();
    const db = admissionDatabase(
      scope === "global" ? { sandboxes: 1 } : {},
      scope === "project" ? { sandboxes: 1 } : {},
    );
    const outcomes = await Promise.allSettled([
      reserveComputeSlot(db, "project", "actor-a"),
      reserveComputeSlot(db, scope === "global" ? "other" : "project", "actor-b"),
    ]);
    expect(outcomes.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find((result) => result.status === "rejected")?.reason).toBeInstanceOf(
      ComputeCapacityError,
    );
    for (const outcome of outcomes)
      if (outcome.status === "fulfilled") {
        outcome.value.release();
        outcome.value.release();
      }
    const next = await reserveComputeSlot(db, "project", "retry-after-failure");
    next.release();
  },
);

test.each(["kaniko", "first-workspace"])(
  "global admission counts %s before workspace persistence",
  async (kind) => {
    const db = admissionDatabase({ sandboxes: 1 });
    resetComputeLedgerForTests();
    const lease = await reserveComputeSlot(db, kind, kind);
    try {
      await expect(reserveComputeSlot(db, "other", "other")).rejects.toBeInstanceOf(
        ComputeCapacityError,
      );
    } finally {
      lease.release();
    }
  },
);

test.each(["kaniko", "first-workspace"])(
  "tracking %s before releasing its lease keeps capacity occupied until destroy",
  async (kind) => {
    const db = admissionDatabase({ sandboxes: 1 });
    resetComputeLedgerForTests();
    const atespace = `proj-${kind.replaceAll("-", "")}`;
    const lease = await reserveComputeSlot(db, kind, kind);
    trackActiveActor(kind, atespace, kind);
    lease.release();
    try {
      await expect(reserveComputeSlot(db, "other", "other")).rejects.toBeInstanceOf(
        ComputeCapacityError,
      );
    } finally {
      untrackActiveActor(atespace, kind);
    }
    const next = await reserveComputeSlot(db, "other", "other");
    next.release();
  },
);

test("tracking an in-flight actor does not double-count its lease", async () => {
  resetComputeLedgerForTests();
  const db = admissionDatabase({ sandboxes: 2 });
  const leaseA = await reserveComputeSlot(db, "project-a", "ws-a");
  trackActiveActor("project-a", "proj-projecta", "ws-a");
  try {
    const leaseB = await reserveComputeSlot(db, "project-b", "ws-b");
    try {
      await expect(reserveComputeSlot(db, "project-c", "ws-c")).rejects.toBeInstanceOf(
        ComputeCapacityError,
      );
    } finally {
      leaseB.release();
    }
  } finally {
    leaseA.release();
    untrackActiveActor("proj-projecta", "ws-a");
  }
});

test.each(["global", "project"] as const)(
  "%s active Actors consume capacity and suspend frees it",
  async (scope) => {
    resetComputeLedgerForTests();
    const db = admissionDatabase(
      scope === "global" ? { sandboxes: 1 } : {},
      scope === "project" ? { sandboxes: 1 } : {},
    );
    trackActiveActor("project", "proj-project", "active");
    trackActiveActor("project", "proj-project", "active");
    const retained = await reserveComputeSlot(db, "project", "active");
    retained.release();
    await expect(reserveComputeSlot(db, "project", "new")).rejects.toBeInstanceOf(
      ComputeCapacityError,
    );
    untrackActiveActor("proj-project", "active");
    untrackActiveActor("proj-project", "active");
    const resumed = await reserveComputeSlot(db, "project", "active");
    trackActiveActor("project", "proj-project", "active");
    resumed.release();
    await expect(reserveComputeSlot(db, "project", "new")).rejects.toBeInstanceOf(
      ComputeCapacityError,
    );
    untrackActiveActor("proj-project", "active");
    const next = await reserveComputeSlot(db, "project", "new");
    next.release();
  },
);

test("project limits do not count another project's Actors", async () => {
  resetComputeLedgerForTests();
  const db = admissionDatabase({}, { sandboxes: 1 });
  trackActiveActor("other", "proj-other", "active");
  const slot = await reserveComputeSlot(db, "project", "active");
  slot.release();
  untrackActiveActor("proj-other", "active");
});

test("startup synchronization seeds active Actors and preserves in-flight admissions", async () => {
  resetComputeLedgerForTests();
  const db = admissionDatabase({ sandboxes: 2 });
  const pending = await reserveComputeSlot(db, "project", "pending");
  syncProjectActors("project", "proj-project", ["recovered", "recovered"]);
  await expect(reserveComputeSlot(db, "other", "new")).rejects.toBeInstanceOf(ComputeCapacityError);
  syncProjectActors("project", "proj-project", []);
  const next = await reserveComputeSlot(db, "other", "new");
  await expect(reserveComputeSlot(db, "other", "third")).rejects.toBeInstanceOf(
    ComputeCapacityError,
  );
  pending.release();
  next.release();
});

test.each([false, true])("leases for the same Actor share a slot (active=%s)", async (active) => {
  resetComputeLedgerForTests();
  const db = admissionDatabase({ sandboxes: 1 });
  if (active) trackActiveActor("project", "proj-project", "actor");
  const [first, second] = await Promise.all([
    reserveComputeSlot(db, "project", "actor"),
    reserveComputeSlot(db, "project", "actor"),
  ]);
  first.release();
  untrackActiveActor("proj-project", "actor");
  await expect(reserveComputeSlot(db, "other", "other")).rejects.toBeInstanceOf(
    ComputeCapacityError,
  );
  second.release();
  const next = await reserveComputeSlot(db, "other", "other");
  next.release();
});

test.each([false, true])(
  "unnamed reservations consume distinct slots (capped=%s)",
  async (capped) => {
    resetComputeLedgerForTests();
    const first = await reserveComputeSlot(
      admissionDatabase(capped ? { sandboxes: 1 } : {}),
      "project",
    );
    await expect(
      reserveComputeSlot(admissionDatabase({ sandboxes: 1 }), "project"),
    ).rejects.toBeInstanceOf(ComputeCapacityError);
    first.release();
    const next = await reserveComputeSlot(admissionDatabase({ sandboxes: 1 }), "project");
    next.release();
  },
);

test.each([
  "ACTOR_STATE_SUSPENDED",
  "ACTOR_STATE_STOPPED",
  "ACTOR_STATE_SUCCEEDED",
  "ACTOR_STATE_CRASHED",
  "ACTOR_STATE_FAILED",
  null,
])("confirmed terminal/missing Actor observations free capacity (%s)", async (state) => {
  resetComputeLedgerForTests();
  const db = admissionDatabase({ sandboxes: 1 });
  const row = {
    id: "workspace",
    projectID: "project",
    atespace: "proj-project",
    actorName: "actor",
    actorUID: "uid",
    kind: "personal",
    createdAt: new Date(),
    updatedAt: new Date(),
  } as WorkspaceActorRow;
  const actor = state ? { metadata: { name: "actor", uid: "uid" }, status: { state } } : null;
  for (const batched of [false, true]) {
    trackActiveActor("project", "proj-project", "actor");
    if (batched)
      await observeWorkspaceComputes([row], {
        listActors: async () => (actor ? [actor] : []) as never,
      });
    else await observeWorkspaceCompute(row, { getActor: async () => actor as never });
    const next = await reserveComputeSlot(db, "other", "new");
    next.release();
  }
});

test("failed observations do not free an active Actor's capacity", async () => {
  resetComputeLedgerForTests();
  const db = admissionDatabase({ sandboxes: 1 });
  const row = {
    id: "workspace",
    projectID: "project",
    atespace: "proj-project",
    actorName: "actor",
    kind: "personal",
    createdAt: new Date(),
    updatedAt: new Date(),
  } as WorkspaceActorRow;
  trackActiveActor("project", "proj-project", "actor");
  await observeWorkspaceCompute(row, {
    getActor: async () => {
      throw new Error("unavailable");
    },
  });
  await expect(reserveComputeSlot(db, "other", "new")).rejects.toBeInstanceOf(ComputeCapacityError);
  untrackActiveActor("proj-project", "actor");
});

test.each([
  ["stale suspended after resume", "ACTOR_STATE_SUSPENDED", true],
  ["stale running after suspend", "ACTOR_STATE_RUNNING", false],
] as const)(
  "stale passive observation cannot overwrite newer lifecycle transition: %s",
  async (_label, observedState, trackedAfterStart) => {
    resetComputeLedgerForTests();
    const db = admissionDatabase({ sandboxes: 1 });
    const row = {
      id: "workspace",
      projectID: "project",
      atespace: "proj-project",
      actorName: "actor",
      actorUID: "uid",
      kind: "personal",
      createdAt: new Date(),
      updatedAt: new Date(),
    } as WorkspaceActorRow;
    if (!trackedAfterStart) trackActiveActor("project", "proj-project", "actor");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pending = observeWorkspaceCompute(row, {
      getActor: async () => {
        entered.resolve();
        await release.promise;
        return {
          metadata: { name: "actor", uid: "uid" },
          status: { state: observedState },
        } as never;
      },
    });
    await entered.promise;
    if (trackedAfterStart) trackActiveActor("project", "proj-project", "actor");
    else untrackActiveActor("proj-project", "actor");
    release.resolve();
    await pending;
    if (trackedAfterStart) {
      await expect(reserveComputeSlot(db, "other", "new")).rejects.toBeInstanceOf(
        ComputeCapacityError,
      );
      untrackActiveActor("proj-project", "actor");
    } else {
      const next = await reserveComputeSlot(db, "other", "new");
      next.release();
    }
  },
);

test.each(["tokens", "priced USD"])(
  "reservation rejects an estimated input floor larger than the remaining %s allowance",
  async (kind) => {
    const db = admissionDatabase(
      kind === "tokens" ? { monthlyTokens: 1 } : { monthlyUsd: 0.01 },
      {},
      kind === "tokens" ? "0" : "9999",
    );
    await expect(
      reserveTokenUsageIn(db, "project", {
        provider: "anthropic",
        model: "claude-sonnet-4",
        estimatedInputTokens: 2,
      }),
    ).rejects.toBeInstanceOf(TokenQuotaError);
  },
);

test.each([
  [null, null, "0", "0", false, 0],
  [100, null, "99", "10", false, 1],
  [100, null, "100", "10", true, 1],
  [null, 50, "0", "50", true, 1],
  [100, 50, "90", "49", false, 1],
  [100, 50, "90", "51", true, 1],
] as const)(
  "token admission global %s project %s",
  async (globalCap, projectCap, globalUsed, projectUsed, blocked, extra) => {
    let selects = 0;
    const monthKey = usageMonthPeriodKey("Europe/Berlin");
    const db = {
      select: (columns: Record<string, unknown>) => {
        selects++;
        const isGlobal = "payload" in columns;
        return {
          from: (table: unknown) => ({
            where: async () => {
              if (table === usagePeriodTotal) {
                const otherUsed =
                  BigInt(globalUsed) > BigInt(projectUsed)
                    ? BigInt(globalUsed) - BigInt(projectUsed)
                    : 0n;
                return [
                  ...(otherUsed > 0n
                    ? [
                        {
                          scopeKey: "project:other",
                          periodKey: monthKey,
                          tokens: otherUsed.toString(),
                          costMicroUsd: "0",
                        },
                      ]
                    : []),
                  {
                    scopeKey: "project:project",
                    periodKey: monthKey,
                    tokens: projectUsed,
                    costMicroUsd: "0",
                  },
                ];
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

describe("Relay usage extraction & recording", () => {
  test.each(["2026-12-31T23:59:00Z", "2027-01-01T00:01:00Z"])(
    "relay request records its own model and billing timestamp %s",
    async (timestamp) => {
      const values: unknown[] = [];
      const db = {
        insert: () => ({
          values: (value: unknown) => {
            values.push(value);
            return { onConflictDoUpdate: async () => [] };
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
