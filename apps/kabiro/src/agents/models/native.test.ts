import { expect, spyOn, test } from "bun:test";
import { anthropic } from "@opencode/ai/providers/anthropic";
import { openai } from "@opencode/ai/providers/openai";
import { createRoot, createSignal, flush } from "solid-js";
import { withEnv } from "../../../../../test/fixtures/integration-helpers";
import { knownModelRejection } from "../orchestrator/turn-publication";
import { createModelsController, modelEnvironment } from "./controller";
import {
  authUser,
  installationSetting,
  modelConnection,
  modelPreference,
  ticket,
  usagePeriodTotal,
  workspace,
  workspaceCodingSession,
} from "#db/schema";
import { usageMonthPeriodKey } from "../../platform/usage/journal";
import { modelRoleConnectionInput } from "#domain/models";
import { runtimeModelToken } from "#domain/runtime";
import { createModelRelay } from "./relay";
import { activeRuns } from "../active-runs";

function startRelayRun(id: string, runID = id) {
  expect(
    activeRuns.start({
      id: runID,
      commandId: id,
      kind: "build",
      projectId: id,
      ticketId: id,
      conversationId: null,
      changeId: id,
      userId: id,
      modelId: "primary",
      skillRevisionIds: [],
      attemptId: id,
      sessionId: "root",
      abort: new AbortController(),
      startedAt: Date.now(),
    }),
  ).toBe(true);
}

test.each(["planning", "build", "subagent"] as const)("low reasoning role %s", (role) => {
  expect(
    modelRoleConnectionInput.safeParse({
      role,
      connectionID: "01994a7d-0000-7000-8000-000000000010",
      modelId: "fast",
      reasoningEffort: "low",
    }).success,
  ).toBe(role !== "build");
});

test.each([null, "fast"] as const)("subagent role falls back cleanly: %s", async (fast) => {
  const connectionID = "01994a7d-0000-7000-8000-000000000010";
  const rows = [
    {
      id: connectionID,
      provider: "openai",
      endpoint: "https://api.openai.com/v1",
      discoveredModels: ["primary", "fast"],
      version: 1,
    },
  ];
  const roles = [
    { scopeKey: "build", connectionID, version: 1, settings: { modelId: "primary" } },
    ...(fast
      ? [
          {
            scopeKey: "subagent",
            connectionID,
            version: 1,
            settings: { modelId: fast, reasoningEffort: "low" },
          },
        ]
      : []),
  ];
  const db = {
    select: () => ({
      from: (table: unknown) => {
        const chain = {
          where: () => chain,
          orderBy: () => chain,
          // biome-ignore lint/suspicious/noThenProperty: Drizzle query fixture.
          then: (resolve: (rows: unknown) => unknown) =>
            Promise.resolve(table === modelConnection ? rows : roles).then(resolve),
        };
        return chain;
      },
    }),
  };
  const ctrl = createModelsController({ db } as never, {
    environment: {
      planningModelId: "primary",
      buildModelId: "primary",
      models: ["primary", "fast"],
      baseURL: undefined,
      apiKey: undefined,
    },
  });
  expect((await ctrl.get()).subagentModelId).toBe(fast);
  expect(await ctrl.resolveRole("subagent", db as never)).toMatchObject({
    modelId: fast ?? "primary",
    modelConnection: { connectionID },
  });
});

test.each(["anthropic", "openai"] as const)(
  "environment model avoids unrelated %s credentials",
  async (provider) => {
    const connectionID = "01994a7d-0000-7000-8000-000000000010";
    const db = {
      select: () => ({
        from: (table: unknown) => {
          const chain = {
            where: () => chain,
            orderBy: () => chain,
            // biome-ignore lint/suspicious/noThenProperty: Drizzle query fixture.
            then: (resolve: (rows: unknown) => unknown) =>
              Promise.resolve(
                table === modelConnection
                  ? [{ id: connectionID, provider, discoveredModels: [] }]
                  : [],
              ).then(resolve),
          };
          return chain;
        },
      }),
    };
    const ctrl = createModelsController({ db } as never, {
      environment: {
        planningModelId: "env-model",
        buildModelId: "env-model",
        models: ["env-model"],
        baseURL: "https://env.test/v1",
        apiKey: "test",
      },
    });
    await withEnv({ KABIRO_MODEL_PROVIDER: "openai" }, async () => {
      expect(
        await ctrl.resolveConnectionForModel(db as never, "env-model", { connectionID }),
      ).toEqual(provider === "openai" ? { connectionID } : undefined);
    });
  },
);

test.each([
  [true, "removed-fast"],
  [false, "removed-fast"],
  [true, "fast"],
  [false, "fast"],
] as const)("build validates %s scoped subagent %s", async (personal, subagentModelId) => {
  const connectionID = "01994a7d-0000-7000-8000-000000000010";
  const db = {
    select: (columns: Record<string, unknown>) => ({
      from: (table: unknown) => {
        const rows =
          table === modelConnection
            ? [
                {
                  id: connectionID,
                  provider: "openai",
                  endpoint: "https://api.openai.com/v1",
                  discoveredModels: ["primary", "fast"],
                  version: 1,
                },
              ]
            : table === authUser
              ? [
                  {
                    accountID: connectionID,
                    projectId: connectionID,
                    disabledAt: null,
                    administratorSince: null,
                    role: "developer",
                    manageProject: false,
                  },
                ]
              : table === modelPreference && "scopeKey" in columns
                ? [
                    {
                      scopeKey: "build",
                      connectionID,
                      version: 1,
                      settings: { modelId: "primary" },
                    },
                  ]
                : [
                    {
                      version: 1,
                      settings: { planningModelId: null, buildModelId: null, subagentModelId },
                    },
                  ];
        const chain = {
          where: () => chain,
          orderBy: () => chain,
          leftJoin: () => chain,
          // biome-ignore lint/suspicious/noThenProperty: Drizzle query fixture.
          then: (resolve: (rows: unknown) => unknown) => Promise.resolve(rows).then(resolve),
        };
        return chain;
      },
    }),
  };
  const ctrl = createModelsController({ db } as never, {
    environment: {
      planningModelId: "primary",
      buildModelId: "primary",
      models: ["primary", "fast"],
      baseURL: undefined,
      apiKey: undefined,
    },
  });
  const resolution = ctrl.resolveRole("build", db as never, {
    projectID: connectionID,
    userID: connectionID,
    personal,
  });
  if (subagentModelId === "removed-fast")
    await expect(resolution).rejects.toThrow("The effective model is no longer approved");
  else expect(await resolution).toMatchObject({ modelId: "primary", subagentModelId: "fast" });
});

test.each([
  ["root", "fast", "primary", false, false],
  ["child", "fast", "fast", false, false],
  ["child", null, "primary", false, false],
  ["child", "fast", "fast", true, false],
  ["child", "fast", "fast", false, true],
] as const)(
  "relay session %s fast %s quota %s",
  async (sessionID, fast, expected, blocked, accountingFails) => {
    const id = "01994a7d-0000-7000-8000-000000000010";
    const childConnection = "01994a7d-0000-7000-8000-000000000020";
    const admission = {
      id,
      commandId: id,
      userId: id,
      kind: "build",
      modelId: "primary",
      modelConnection: { connectionID: id },
      skillRevisionIds: [],
      subagentReasoning: "low",
      ...(fast
        ? { subagentModelId: fast, subagentModelConnection: { connectionID: childConnection } }
        : {}),
    };
    const db = {
      insert: () => ({
        values: async () => {
          throw new Error("Ledger unavailable");
        },
      }),
      select: (columns: Record<string, unknown>) => ({
        from: (table: unknown) => {
          const resolve = async () => {
            if (table === workspace)
              return [
                { id, kind: "ticket", ticketId: id, projectId: id, ownerUserId: id, actorUid: id },
              ];
            if (table === ticket) return [{ id, sessionID: "root", admission }];
            if (table === authUser)
              return [{ disabledAt: null, administratorSince: null, role: "developer" }];
            if (table === installationSetting)
              return [{ payload: { policy: { monthlyTokens: blocked ? 1 : null } } }];
            if (table === usagePeriodTotal) {
              const monthKey = usageMonthPeriodKey("UTC");
              return [
                { scopeKey: "global", periodKey: monthKey, tokens: "1", costMicroUsd: "0" },
                { scopeKey: `project:${id}`, periodKey: monthKey, tokens: "1", costMicroUsd: "0" },
              ];
            }
            if ("tokens" in columns) return [{ tokens: "1" }];
            return [];
          };
          return {
            leftJoin: () => ({ where: resolve }),
            where: resolve,
          };
        },
      }),
    };
    const connections: string[] = [];
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        requests++;
        const payload = await request.json();
        expect(payload.model).toBe(expected);
        if (sessionID === "child" && fast) expect(payload.reasoning?.effort).toBe("low");
        return Response.json(
          accountingFails ? { usage: { input_tokens: 10, output_tokens: 2 } } : { ok: true },
        );
      },
    });
    const logs = spyOn(console, "error").mockImplementation(() => {});
    startRelayRun(id);
    try {
      const relay = createModelRelay(
        { db } as never,
        "secret",
        undefined,
        {
          resolveConnection: async (connectionID: string) => {
            connections.push(connectionID);
            return { provider: "openai", baseURL: server.url.origin, apiKey: "key" };
          },
        } as never,
        { root: async () => "root" },
      );
      const response = await relay(
        new Request("http://kabiro.test/relay", {
          method: "POST",
          headers: {
            authorization: `Bearer ${runtimeModelToken("secret", id, 1)}`,
            "x-opencode-session-id": sessionID,
          },
          body: JSON.stringify({ model: "primary" }),
        }),
        id,
        "responses",
      );
      expect(response.status).toBe(blocked ? 429 : 200);
      expect(requests).toBe(blocked ? 0 : 1);
      // Provider identity is resolved once before budget admission, including rejected requests.
      expect(connections).toEqual([sessionID === "child" && fast ? childConnection : id]);
      if (blocked) expect((await response.json()).error.message).toContain("Monthly token quota");
      else await response.text();
      expect(
        logs.mock.calls.some((call) => String(call[0]).includes("Relay usage accounting failed")),
      ).toBe(accountingFails);
      if (!blocked && !accountingFails) {
        const request = () =>
          new Request("http://kabiro.test/relay", {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtimeModelToken("secret", id, 1)}`,
              "x-opencode-session-id": sessionID,
            },
            body: JSON.stringify({ model: "primary" }),
          });
        activeRuns.finish(id);
        expect((await relay(request(), id, "responses")).status).toBe(403);
        admission.id = crypto.randomUUID();
        startRelayRun(id, admission.id);
        const nextTurn = await relay(request(), id, "responses");
        expect(nextTurn.status).toBe(200);
        await nextTurn.text();
        activeRuns.finish(admission.id);
      }
    } finally {
      activeRuns.finish(id);
      logs.mockRestore();
      server.stop(true);
    }
  },
);

test.each([false, true] as const)(
  "resolveConnection caches immutable secretKey and reloads on key rotation=%s",
  async (rotate) => {
    const connectionID = "01994a7d-0000-7000-8000-000000000010";
    let secretKey = `models/${connectionID}/01994a7d-0000-7000-8000-000000000001`;
    let secretReads = 0;
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                id: connectionID,
                provider: "openai",
                endpoint: "https://api.openai.com/v1",
                secretKey,
                version: 1,
                discoveredModels: [],
              },
            ],
          }),
        }),
      }),
    };
    const ctrl = createModelsController({ db } as never, {
      secrets: {
        configured: true,
        read: async (key) => {
          secretReads++;
          return {
            connectionID,
            provider: "openai",
            endpoint: "https://api.openai.com/v1",
            apiKey: key.endsWith("2") ? "sk-rotated" : "sk-initial",
          };
        },
        create: async () => {},
      },
    });
    const first = await ctrl.resolveConnection(connectionID);
    if (rotate) secretKey = `models/${connectionID}/01994a7d-0000-7000-8000-000000000002`;
    const second = await ctrl.resolveConnection(connectionID);
    expect(first.apiKey).toBe("sk-initial");
    expect(second.apiKey).toBe(rotate ? "sk-rotated" : "sk-initial");
    expect(secretReads).toBe(rotate ? 2 : 1);
  },
);

test.each([
  [null, 200],
  [["01994a7d-0000-7000-8000-000000000010"], 200],
  [["01994a7d-0000-7000-8000-000000000099"], 403],
  [[], 403],
] as const)(
  "relay enforces project connection allowlist %j -> %s",
  async (allowedConnectionIds, expectedStatus) => {
    const id = "01994a7d-0000-7000-8000-000000000010";
    const admission = {
      id,
      commandId: id,
      userId: id,
      kind: "build",
      modelId: "primary",
      modelConnection: { connectionID: id },
      skillRevisionIds: [],
    };
    const db = {
      select: () => ({
        from: (table: unknown) => {
          const resolve = async () => {
            if (table === workspace)
              return [
                { id, kind: "ticket", ticketId: id, projectId: id, ownerUserId: id, actorUid: id },
              ];
            if (table === ticket) return [{ id, sessionID: "root", admission }];
            if (table === authUser)
              return [{ disabledAt: null, administratorSince: null, role: "developer" }];
            if (table === modelPreference && allowedConnectionIds !== null)
              return [{ settings: { allowedConnectionIds } }];
            return [];
          };
          return {
            leftJoin: () => ({ where: resolve }),
            where: resolve,
          };
        },
      }),
    };
    let upstreamHits = 0;
    const server = Bun.serve({
      port: 0,
      fetch: () => {
        upstreamHits++;
        return Response.json({ ok: true });
      },
    });
    startRelayRun(id);
    try {
      const relay = createModelRelay(
        { db } as never,
        "secret",
        undefined,
        {
          resolveConnection: async () => ({
            provider: "openai",
            baseURL: server.url.origin,
            apiKey: "key",
          }),
        } as never,
        { root: async () => "root" },
      );
      const response = await relay(
        new Request("http://kabiro.test/relay", {
          method: "POST",
          headers: {
            authorization: `Bearer ${runtimeModelToken("secret", id, 1)}`,
            "x-opencode-session-id": "root",
          },
          body: JSON.stringify({ model: "primary" }),
        }),
        id,
        "responses",
      );
      expect(response.status).toBe(expectedStatus);
      expect(upstreamHits).toBe(expectedStatus === 200 ? 1 : 0);
      await response.text();
    } finally {
      activeRuns.finish(id);
      server.stop(true);
    }
  },
);

test.each([
  [
    "stopped personal workspace (actorUid null)",
    "personal",
    null,
    true,
    null,
    "developer",
    true,
    403,
  ],
  ["revoked hub authority", "personal", "actor-1", false, null, "developer", true, 403],
  ["disabled account", "personal", "actor-1", true, new Date(), "developer", true, 403],
  ["revoked project membership", "personal", "actor-1", true, null, null, true, 403],
  [
    "demoted contributor on personal workspace",
    "personal",
    "actor-1",
    true,
    null,
    "product-contributor",
    true,
    403,
  ],
  ["mismatched personal owner", "personal", "actor-1", true, null, "developer", false, 403],
  ["user revocation", "personal", "actor-1", true, null, "developer", true, 200],
  ["membership revocation", "personal", "actor-1", true, null, "developer", true, 200],
  ["session revocation", "personal", "actor-1", true, null, "developer", true, 200],
  ["workspace revocation", "personal", "actor-1", true, null, "developer", true, 200],
  ["pending request revocation", "personal", "actor-1", true, null, "developer", true, 200],
  [
    "concurrent first request revocation",
    "personal",
    "actor-1",
    true,
    null,
    "developer",
    true,
    403,
  ],
  [
    "active developer personal workspace",
    "personal",
    "actor-1",
    true,
    null,
    "developer",
    true,
    200,
  ],
] as const)(
  "relay rejects revoked/inactive authority: %s",
  async (_label, kind, actorUid, hubActive, disabledAt, role, ownerMatches, expectedStatus) => {
    const id = "01994a7d-0000-7000-8000-000000000010";
    const other = "01994a7d-0000-7000-8000-000000000099";
    const admission = {
      id,
      commandId: id,
      userId: id,
      kind: "build",
      modelId: "primary",
      modelConnection: { connectionID: id },
      skillRevisionIds: [],
    };
    let providerWait: { entered: () => void; release: Promise<void> } | undefined;
    let authorityReads = 0;
    const db = {
      select: () => ({
        from: (table: unknown) => {
          const resolve = async () => {
            if (table === workspace || table === workspaceCodingSession || table === authUser)
              authorityReads++;
            if (table === workspace)
              return [
                {
                  id,
                  kind,
                  ticketId: null,
                  projectId: id,
                  ownerUserId: ownerMatches ? id : other,
                  actorUid,
                },
              ];
            if (table === workspaceCodingSession) return [{ id, sessionID: "root", admission }];
            if (table === authUser) return [{ disabledAt, administratorSince: null, role }];
            return [];
          };
          return {
            leftJoin: () => ({ where: resolve }),
            where: resolve,
          };
        },
      }),
    };
    let upstreamHits = 0;
    const server = Bun.serve({
      port: 0,
      fetch: () => {
        upstreamHits++;
        return Response.json({ ok: true });
      },
    });
    try {
      const relay = createModelRelay(
        { db } as never,
        "secret",
        undefined,
        {
          resolveConnection: async () => {
            providerWait?.entered();
            if (providerWait) await providerWait.release;
            return { provider: "openai", baseURL: server.url.origin, apiKey: "key" };
          },
        } as never,
        { root: async () => "root" },
        () => hubActive,
      );
      const makeRequest = () =>
        new Request("http://kabiro.test/relay", {
          method: "POST",
          headers: {
            authorization: `Bearer ${runtimeModelToken("secret", id, 1)}`,
            "x-opencode-session-id": "root",
          },
          body: JSON.stringify({ model: "primary" }),
        });
      if (_label === "concurrent first request revocation") {
        let enteredCount = 0;
        const bothEntered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        providerWait = {
          entered: () => {
            if (++enteredCount === 2) bothEntered.resolve();
          },
          release: release.promise,
        };
        const first = relay(makeRequest(), id, "responses");
        const second = relay(makeRequest(), id, "responses");
        await bothEntered.promise;
        relay.revokeUser(id);
        release.resolve();
        const responses = await Promise.all([first, second]);
        expect(responses.map((res) => res.status)).toEqual([403, 403]);
        expect(upstreamHits).toBe(0);
        return;
      }
      const response = await relay(makeRequest(), id, "responses");
      expect(response.status).toBe(expectedStatus);
      expect(upstreamHits).toBe(expectedStatus === 200 ? 1 : 0);
      await response.text();
      if (expectedStatus === 200) {
        const reads = authorityReads;
        const request = () =>
          new Request("http://kabiro.test/relay", {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtimeModelToken("secret", id, 1)}`,
              "x-opencode-session-id": "root",
            },
            body: JSON.stringify({ model: "primary" }),
          });
        const repeated = await relay(request(), id, "responses");
        expect(repeated.status).toBe(200);
        await repeated.text();
        expect(authorityReads).toBe(reads);
        if (_label === "pending request revocation") {
          const entered = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          providerWait = { entered: () => entered.resolve(), release: release.promise };
          const pending = relay(request(), id, "responses");
          await entered.promise;
          relay.revokeUser(id);
          release.resolve();
          expect((await pending).status).toBe(403);
        } else if (_label === "user revocation") relay.revokeUser(id);
        else if (_label === "membership revocation") relay.revokeProjectUser(id, id);
        else if (_label === "session revocation") relay.revokeSession(id, "root");
        else relay.revokeWorkspace(id);
        expect((await relay(request(), id, "responses")).status).toBe(403);
        expect(authorityReads).toBe(reads);
        expect(upstreamHits).toBe(2);
      }
    } finally {
      server.stop(true);
    }
  },
);
import * as nm from "./native";

test.each(["system", "project", "personal"] as const)(
  "Models scope follows router search and history: %s",
  async (initial) => {
    const source = await Bun.file(`${import.meta.dir}/settings.tsx`).text();
    const start = source.indexOf("export function ModelSettings(");
    const prefix = source.slice(start, source.indexOf("  return (", start));
    const setup = `${prefix}return selectedScope;\n}`;
    const code = new Bun.Transpiler({ loader: "ts" }).transformSync(
      setup.replace("export function", "function"),
    );
    const mount = new Function("createMemo", "t", `${code}\nreturn ModelSettings;`)(
      (compute: () => unknown) => compute,
      (key: string) => key,
    );
    createRoot((dispose) => {
      try {
        const [routeScope, navigate] = createSignal<string>(initial);
        const props = {
          systemManager: true,
          projectManager: true,
          developer: true,
          project: { id: "p", name: "Project" },
          get scope() {
            return routeScope();
          },
          onScopeChange: navigate,
        };
        const selected = mount(props) as () => string;
        expect(selected()).toBe(initial);
        for (const next of ["personal", "system", "project", initial]) {
          navigate(next);
          flush();
          expect(selected()).toBe(next);
        }
        props.onScopeChange("personal");
        flush();
        expect(selected()).toBe("personal");
        expect(source).not.toContain("rawScope");
        expect(source).toContain("onChange={props.onScopeChange}");
      } finally {
        dispose();
      }
    });
    const workspace = await Bun.file(
      `${import.meta.dir}/../../app/desktop/settings-workspace.tsx`,
    ).text();
    expect(workspace).toContain("scope={selection().scope}");
    expect(workspace).toContain('onScopeChange={(scope) => selectCategory(scope, "models")}');
  },
);

test("catalogue, endpoint validation, execution bounds, and env defaults", async () => {
  const byP = new Map(nm.providerCatalogue().map((e) => [e.provider, e.models]));
  expect([...byP.keys()]).toEqual(["openai", "anthropic", "deepseek", "google"]);
  const [oaiSdk, anthSdk] = [new Set<string>(openai().models), new Set<string>(anthropic().models)];
  for (const id of byP.get("openai") ?? []) expect(oaiSdk.has(id)).toBe(true);
  for (const id of byP.get("anthropic") ?? []) expect(anthSdk.has(id)).toBe(true);
  expect([
    byP.get("google")?.includes("gemini-2.5-flash"),
    byP.get("openai")?.includes("gpt-4.1"),
    byP.get("anthropic")?.includes("claude-sonnet-4-6"),
  ]).toEqual([true, true, true]);
  expect(byP.get("openai")).not.toContain("text-embedding-3-large");
  expect(nm.createNativeModel({ provider: "openai", apiKey: "u" }, "gpt-6.1-sol").api.name).toBe(
    "responses",
  );

  expect(nm.validateModelEndpoint({ provider: "anthropic", endpoint: null })).toBe(
    "https://api.anthropic.com/v1",
  );
  for (const bad of "http://p.test/v1 https://k@p.test/v1 https://p.test/v1?k=1 https://api.anthropic.com/proxy https://p.test/%2e%2e/v1".split(
    " ",
  ))
    expect(() => nm.validateModelEndpoint({ provider: "anthropic", endpoint: bad })).toThrow();
  const priv = { provider: "openai" as const, endpoint: "https://private.test/v1" };
  expect(() => nm.validateModelEndpoint(priv)).toThrow("modelAllowedOrigins");
  expect(
    nm.validateModelEndpoint({ ...priv, endpoint: `${priv.endpoint}/` }, ["https://private.test"]),
  ).toBe(priv.endpoint);

  expect([
    knownModelRejection({ cause: { statusCode: 429 } }),
    knownModelRejection({ statusCode: 503 }),
  ]).toEqual([true, false]);

  const envRecord = Object.fromEntries(
    "PROJECT_AGENT_MODEL AGENT_MODEL_ID MODEL_BASE_URL MODEL_API_KEY"
      .split(" ")
      .map((k) => [`KABIRO_${k}`, "  "]),
  );
  await withEnv(envRecord, () => {
    const e = modelEnvironment();
    expect([e.planningModelId, e.buildModelId, e.baseURL, e.apiKey]).toEqual([
      "kabiro-planning-model",
      "kabiro-coding-model",
      undefined,
      undefined,
    ]);
  });
});
